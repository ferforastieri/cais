use std::time::SystemTime;

use axum::{
    Json,
    body::{Body, Bytes},
    extract::{FromRequest, Path, Query, Request, State},
    http::{HeaderMap, HeaderValue, Method, StatusCode, header},
    response::{IntoResponse, Response},
};
use serde::{Deserialize, Serialize};
use tokio::{
    fs::File as TokioFile,
    io::{AsyncReadExt, AsyncSeekExt},
};
use tokio_util::io::ReaderStream;

use crate::{
    AppState,
    auth::AuthSession,
    filesystem::{
        self, DEFAULT_TEXT_PAGE_BYTES, DEFAULT_TEXT_PAGE_LINES, FileError, MAX_TEXT_PAGE_BYTES,
        MAX_TEXT_PAGE_LINES, TextWindow,
    },
    http::{error::ApiError, files::map_browse_error},
    thumbnails::{self, ThumbError},
};

/// Query da leitura de texto.
#[derive(Debug, Deserialize)]
pub struct FileQuery {
    pub path: Option<String>,
    pub start_line: Option<String>,
    pub max_lines: Option<String>,
    pub max_bytes: Option<String>,
    pub full: Option<String>,
}

/// Query da miniatura de imagem.
#[derive(Debug, Deserialize)]
pub struct ThumbnailQuery {
    pub path: Option<String>,
    pub size: Option<String>,
}

/// Query do arquivo bruto.
#[derive(Debug, Deserialize)]
pub struct RawQuery {
    pub path: Option<String>,
    /// Aceita apenas `utf-8`; confirma a conversão explícita de um arquivo
    /// binário ou UTF-16 na gravação.
    pub encoding: Option<String>,
    /// Confirma a gravação de um trecho contíguo do arquivo, como a remoção
    /// intencional de um bloco inteiro.
    pub allow_partial: Option<String>,
}

/// Corpo limitado pelo `max_text_file_bytes` configurado.
///
/// O limite global de 16 KiB continua valendo para as rotas de autenticação;
/// esta rota aplica o próprio teto antes de ler o corpo.
pub struct LimitedBytes(pub Bytes);

impl FromRequest<AppState> for LimitedBytes {
    type Rejection = ApiError;

    async fn from_request(mut request: Request, state: &AppState) -> Result<Self, Self::Rejection> {
        let limit = usize::try_from(state.config.max_text_file_bytes)
            .unwrap_or(usize::MAX)
            .saturating_add(4096);
        axum::extract::DefaultBodyLimit::max(limit).apply(&mut request);

        let bytes = Bytes::from_request(request, state)
            .await
            .map_err(|_| ApiError::payload_too_large(state.config.max_text_file_bytes))?;

        Ok(Self(bytes))
    }
}

#[derive(Debug, Serialize)]
pub struct ConflictBody {
    pub error: String,
    pub code: &'static str,
    pub current_hash: Option<String>,
    pub current_size: u64,
}

/// Lê uma faixa de texto com hash do arquivo inteiro.
pub async fn read(
    State(state): State<AppState>,
    Path(root): Path<String>,
    Query(query): Query<FileQuery>,
    AuthSession(session): AuthSession,
) -> Result<Json<filesystem::TextContent>, ApiError> {
    let path = required_path(query.path.as_deref())?;
    let full = matches!(query.full.as_deref(), Some("1" | "true" | "sim"));
    let window = if full {
        TextWindow {
            start_line: 1,
            max_lines: MAX_TEXT_PAGE_LINES,
            max_bytes: usize::try_from(state.config.max_text_file_bytes)
                .unwrap_or(MAX_TEXT_PAGE_BYTES),
            full: true,
        }
    } else {
        TextWindow {
            start_line: parse_bounded(
                query.start_line.as_deref(),
                1,
                1,
                MAX_TEXT_PAGE_LINES,
                "start_line",
            )?,
            max_lines: parse_bounded(
                query.max_lines.as_deref(),
                DEFAULT_TEXT_PAGE_LINES,
                1,
                MAX_TEXT_PAGE_LINES,
                "max_lines",
            )?,
            max_bytes: parse_bounded(
                query.max_bytes.as_deref(),
                DEFAULT_TEXT_PAGE_BYTES,
                1,
                MAX_TEXT_PAGE_BYTES,
                "max_bytes",
            )?,
            full: false,
        }
    };

    let config = state.files_matching(&session, Some(root.clone())).await?;
    let file_path = path.to_string();
    let content = tokio::task::spawn_blocking(move || {
        filesystem::read_text_file(
            &config,
            &root,
            &file_path,
            window,
            config.max_text_file_bytes,
        )
    })
    .await
    .map_err(|error| {
        tracing::error!(%error, "falha na tarefa de leitura de arquivo");
        ApiError::internal()
    })?
    .map_err(map_file_error)?;

    Ok(Json(content))
}

/// Grava o arquivo inteiro, exigindo `If-Match` com o hash atual.
pub async fn save(
    State(state): State<AppState>,
    Path(root): Path<String>,
    Query(query): Query<RawQuery>,
    AuthSession(session): AuthSession,
    headers: HeaderMap,
    body: LimitedBytes,
) -> Result<Response, ApiError> {
    let path = required_path(query.path.as_deref())?;
    let if_match = headers
        .get(header::IF_MATCH)
        .and_then(|value| value.to_str().ok())
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(ApiError::if_match_required)?;

    if !if_match.starts_with("sha256:") {
        return Err(ApiError::bad_request(
            "If-Match precisa ser o hash sha256 devolvido pela leitura",
        ));
    }

    if body.0.len() as u64 > state.config.max_text_file_bytes {
        return Err(ApiError::payload_too_large(
            state.config.max_text_file_bytes,
        ));
    }

    let allow_non_utf8 = match query.encoding.as_deref() {
        None => false,
        Some(value) if matches!(value.to_ascii_lowercase().as_str(), "utf-8" | "utf8") => true,
        Some(_) => {
            return Err(ApiError::bad_request(
                "encoding suportado nesta versão: utf-8",
            ));
        }
    };
    let allow_partial = matches!(query.allow_partial.as_deref(), Some("1" | "true" | "sim"));

    let content = std::str::from_utf8(&body.0)
        .map_err(|_| ApiError::bad_request("o conteúdo enviado não é UTF-8 válido"))?
        .to_string();
    let config = state.files_matching(&session, Some(root.clone())).await?;
    let file_path = path.to_string();
    let if_match = if_match.to_string();
    let if_match_audit = if_match.clone();
    let audit_root = root.clone();

    let result = tokio::task::spawn_blocking(move || {
        filesystem::save_text_file(
            &config,
            &root,
            &file_path,
            &if_match,
            &content,
            filesystem::SaveOptions {
                size_limit: config.max_text_file_bytes,
                allow_non_utf8,
                allow_partial,
            },
        )
    })
    .await
    .map_err(|error| {
        tracing::error!(%error, "falha na tarefa de gravação de arquivo");
        ApiError::internal()
    })?;

    match result {
        Ok(saved) => {
            tracing::info!(
                usuario = %log_field(&session.username),
                raiz = %log_field(&audit_root),
                caminho = %log_field(&saved.path),
                hash_antes = %log_field(&if_match_audit),
                hash_depois = %log_field(&saved.hash),
                tamanho = saved.size,
                "arquivo gravado"
            );

            Ok(Json(saved).into_response())
        }
        Err(FileError::Conflict {
            current_hash,
            current_size,
        }) => Ok((
            StatusCode::CONFLICT,
            Json(ConflictBody {
                error: "o arquivo mudou desde a leitura; recarregue e tente de novo".to_string(),
                code: "conflito_de_conteudo",
                current_hash,
                current_size,
            }),
        )
            .into_response()),
        Err(FileError::PartialSave {
            current_hash,
            current_size,
        }) => Ok((
            StatusCode::CONFLICT,
            Json(ConflictBody {
                error: "o conteúdo enviado é um trecho contíguo do arquivo; envie o arquivo inteiro ou confirme a remoção com allow_partial=1".to_string(),
                code: "conteudo_parcial",
                current_hash: Some(current_hash),
                current_size,
            }),
        )
            .into_response()),
        Err(error) => Err(map_file_error(error)),
    }
}

/// Serve imagem, PDF, áudio, vídeo e outros binários com Range e cache.
pub async fn raw(
    State(state): State<AppState>,
    Path(root): Path<String>,
    Query(query): Query<RawQuery>,
    method: Method,
    headers: HeaderMap,
    AuthSession(session): AuthSession,
) -> Result<Response, ApiError> {
    let path = required_path(query.path.as_deref())?;
    let config = state.files_matching(&session, Some(root.clone())).await?;
    let root_for_task = root.clone();
    let path_for_task = path.to_string();

    let (resolved, file) = tokio::task::spawn_blocking(move || {
        let resolved = filesystem::resolve_file(&config, &root_for_task, &path_for_task)
            .map_err(map_file_error)?;
        let file = filesystem::open_file(&resolved.root_path, &resolved.canonical)
            .map_err(map_browse_error)?;
        Ok::<_, ApiError>((resolved, file))
    })
    .await
    .map_err(|error| {
        tracing::error!(%error, "falha na tarefa de abertura de mídia");
        ApiError::internal()
    })??;

    stream_file(file, &resolved.relative, method, headers).await
}

pub(crate) async fn stream_file(
    file: std::fs::File,
    relative: &str,
    method: Method,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let metadata = file.metadata().map_err(|_| ApiError::internal())?;
    let size = metadata.len();
    let mime = mime_guess::from_path(relative)
        .first_or_octet_stream()
        .to_string();
    let modified = metadata.modified().ok();
    let etag = media_etag(&metadata);
    let previewable = (mime.starts_with("image/") && mime != "image/svg+xml")
        || mime.starts_with("audio/")
        || mime.starts_with("video/");

    let mut headers_out = HeaderMap::new();
    headers_out.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_str(&mime)
            .unwrap_or_else(|_| HeaderValue::from_static("application/octet-stream")),
    );
    headers_out.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    headers_out.insert(
        header::ETAG,
        HeaderValue::from_str(&etag).map_err(|_| ApiError::internal())?,
    );
    headers_out.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-cache"),
    );
    if !previewable {
        // HTML, SVG, JS e outros tipos ativos nunca são abertos inline na
        // origem do app; o link bruto vira download.
        headers_out.insert(
            header::CONTENT_DISPOSITION,
            HeaderValue::from_static("attachment"),
        );
    }
    if let Some(modified) = modified {
        headers_out.insert(
            header::LAST_MODIFIED,
            HeaderValue::from_str(&httpdate::fmt_http_date(modified))
                .map_err(|_| ApiError::internal())?,
        );
    }

    if not_modified(&headers, &etag, modified) {
        let mut response = StatusCode::NOT_MODIFIED.into_response();
        *response.headers_mut() = headers_out;
        return Ok(response);
    }

    let range_allowed = headers
        .get(header::IF_RANGE)
        .map(|value| if_range_matches(value, &etag, modified))
        .unwrap_or(true);
    let range = if !range_allowed {
        // If-Range de outra versão: serve o arquivo inteiro, nunca um 206
        // montado sobre bytes que o cliente não pediu.
        None
    } else {
        match headers.get(header::RANGE) {
            Some(value) => {
                let raw = value
                    .to_str()
                    .map_err(|_| ApiError::bad_request("Range inválido"))?;
                match parse_range(raw, size) {
                    Ok(range) => Some(range),
                    Err(()) => {
                        let mut response = StatusCode::RANGE_NOT_SATISFIABLE.into_response();
                        response.headers_mut().insert(
                            header::CONTENT_RANGE,
                            HeaderValue::from_str(&format!("bytes */{size}"))
                                .map_err(|_| ApiError::internal())?,
                        );
                        return Ok(response);
                    }
                }
            }
            None => None,
        }
    };

    let (status, start, length) = match range {
        Some((start, end)) => (
            StatusCode::PARTIAL_CONTENT,
            start,
            end.saturating_sub(start).saturating_add(1),
        ),
        None => (StatusCode::OK, 0, size),
    };

    if let Some((start, end)) = range {
        headers_out.insert(
            header::CONTENT_RANGE,
            HeaderValue::from_str(&format!("bytes {start}-{end}/{size}"))
                .map_err(|_| ApiError::internal())?,
        );
    }
    headers_out.insert(
        header::CONTENT_LENGTH,
        HeaderValue::from_str(&length.to_string()).map_err(|_| ApiError::internal())?,
    );

    let body = if method == Method::HEAD {
        Body::empty()
    } else {
        let mut file = TokioFile::from_std(file);
        if start > 0 {
            file.seek(std::io::SeekFrom::Start(start))
                .await
                .map_err(|_| ApiError::internal())?;
        }
        let reader = file.take(length);
        Body::from_stream(ReaderStream::with_capacity(reader, 64 * 1024))
    };

    let mut response = Response::new(body);
    *response.status_mut() = status;
    *response.headers_mut() = headers_out;

    Ok(response)
}

/// Devolve uma miniatura WebP sem perda para listas e grades.
///
/// O arquivo original não é alterado: a prévia e o download continuam usando
/// `/raw`, que entrega os bytes originais sem compressão.
pub async fn thumbnail(
    State(state): State<AppState>,
    Path(root): Path<String>,
    Query(query): Query<ThumbnailQuery>,
    headers: HeaderMap,
    AuthSession(session): AuthSession,
) -> Result<Response, ApiError> {
    let path = required_path(query.path.as_deref())?.to_string();
    let edge = match query.size.as_deref() {
        None => 256,
        Some(raw) => raw.parse::<u32>().map_err(|_| {
            ApiError::bad_request("size precisa ser um número inteiro entre 32 e 640")
        })?,
    };
    if !(thumbnails::MIN_EDGE..=thumbnails::MAX_EDGE).contains(&edge) {
        return Err(ApiError::bad_request(
            "size precisa ser um número inteiro entre 32 e 640",
        ));
    }

    let config = state.files_matching(&session, Some(root.clone())).await?;
    let root_for_task = root.clone();
    let permit = thumbnails::permit().await;
    let result = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        let resolved =
            filesystem::resolve_file(&config, &root_for_task, &path).map_err(map_file_error)?;
        let mut file = filesystem::open_file(&resolved.root_path, &resolved.canonical)
            .map_err(map_browse_error)?;
        let metadata = file.metadata().map_err(|_| ApiError::internal())?;
        let modified = metadata.modified().ok();
        thumbnails::generate(
            &mut file,
            resolved.canonical.clone(),
            metadata.len(),
            modified,
            edge,
        )
        .map_err(map_thumb_error)
    })
    .await
    .map_err(|error| {
        tracing::error!(%error, "falha na tarefa de miniatura");
        ApiError::internal()
    })??;

    let mut headers_out = HeaderMap::new();
    headers_out.insert(header::CONTENT_TYPE, HeaderValue::from_static("image/webp"));
    headers_out.insert(
        header::ETAG,
        HeaderValue::from_str(&result.etag).map_err(|_| ApiError::internal())?,
    );
    headers_out.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-store"),
    );

    if not_modified(&headers, &result.etag, None) {
        let mut response = StatusCode::NOT_MODIFIED.into_response();
        *response.headers_mut() = headers_out;
        return Ok(response);
    }

    headers_out.insert(
        header::CONTENT_LENGTH,
        HeaderValue::from_str(&result.bytes.len().to_string()).map_err(|_| ApiError::internal())?,
    );
    let mut response = Response::new(Body::from(result.bytes.as_ref().clone()));
    *response.status_mut() = StatusCode::OK;
    *response.headers_mut() = headers_out;
    Ok(response)
}

fn map_thumb_error(error: ThumbError) -> ApiError {
    match error {
        ThumbError::Unsupported | ThumbError::TooLarge => {
            ApiError::unsupported("esta imagem não tem miniatura disponível")
        }
        ThumbError::Decode | ThumbError::Encode => {
            ApiError::unsupported("não foi possível gerar a miniatura desta imagem")
        }
        ThumbError::Io => ApiError::internal(),
    }
}

fn required_path(raw: Option<&str>) -> Result<&str, ApiError> {
    raw.filter(|value| !value.is_empty())
        .ok_or_else(|| ApiError::bad_request("path é obrigatório"))
}

/// Codifica um campo de auditoria como string JSON, para que `\n`, aspas e
/// controles não criem linhas falsas no log.
fn log_field(value: &str) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| "\"\"".to_string())
}

fn parse_bounded(
    raw: Option<&str>,
    default: usize,
    minimum: usize,
    maximum: usize,
    name: &'static str,
) -> Result<usize, ApiError> {
    let Some(raw) = raw else {
        return Ok(default);
    };

    let value = raw.parse::<usize>().map_err(|_| {
        ApiError::bad_request(match name {
            "start_line" => "start_line precisa ser um número inteiro",
            "max_lines" => "max_lines precisa ser um número inteiro",
            _ => "max_bytes precisa ser um número inteiro",
        })
    })?;

    if value < minimum || value > maximum {
        return Err(ApiError::bad_request(match name {
            "start_line" => "start_line precisa ser maior ou igual a 1",
            "max_lines" => "max_lines fora do intervalo permitido",
            _ => "max_bytes fora do intervalo permitido",
        }));
    }

    Ok(value)
}

fn map_file_error(error: FileError) -> ApiError {
    match error {
        FileError::Browse(error) => map_browse_error(error),
        FileError::NotFile => ApiError::not_a_file(),
        FileError::TooLarge { limit, size } => ApiError::file_too_large(limit, size),
        FileError::NotEditable { reason } => ApiError::not_editable(reason),
        FileError::TooManyLines { limit } => ApiError::too_many_lines(limit),
        FileError::ReadOnly => ApiError::read_only_root(),
        FileError::Conflict { .. } => ApiError::conflict("o arquivo mudou desde a leitura"),
        FileError::PartialSave { .. } => {
            ApiError::conflict("o conteúdo enviado é um trecho contíguo do arquivo")
        }
        FileError::Internal => ApiError::internal(),
    }
}

fn media_etag(metadata: &std::fs::Metadata) -> String {
    let modified = metadata
        .modified()
        .ok()
        .and_then(|value| value.duration_since(SystemTime::UNIX_EPOCH).ok())
        .map(|value| value.as_nanos())
        .unwrap_or(0);

    format!("\"{:x}-{:x}\"", metadata.len(), modified)
}

fn if_range_matches(value: &HeaderValue, etag: &str, modified: Option<SystemTime>) -> bool {
    let Ok(raw) = value.to_str() else {
        return false;
    };
    let raw = raw.trim();

    if raw.starts_with('"') || raw.starts_with("W/") {
        // O ETag emitido é forte; um validador fraco nunca vale para If-Range.
        return raw == etag;
    }

    let (Ok(since), Some(modified)) = (httpdate::parse_http_date(raw), modified) else {
        return false;
    };
    let modified = modified
        .duration_since(SystemTime::UNIX_EPOCH)
        .map(|value| value.as_secs())
        .unwrap_or(0);
    let since = since
        .duration_since(SystemTime::UNIX_EPOCH)
        .map(|value| value.as_secs())
        .unwrap_or(0);

    modified <= since
}

fn not_modified(headers: &HeaderMap, etag: &str, modified: Option<SystemTime>) -> bool {
    if let Some(value) = headers.get(header::IF_NONE_MATCH) {
        let Ok(value) = value.to_str() else {
            return false;
        };

        return value
            .split(',')
            .map(str::trim)
            .any(|candidate| candidate == "*" || candidate == etag);
    }

    if let (Some(value), Some(modified)) = (headers.get(header::IF_MODIFIED_SINCE), modified) {
        let Ok(value) = value.to_str() else {
            return false;
        };
        let Ok(since) = httpdate::parse_http_date(value) else {
            return false;
        };
        let modified = modified
            .duration_since(SystemTime::UNIX_EPOCH)
            .map(|value| value.as_secs())
            .unwrap_or(0);
        let since = since
            .duration_since(SystemTime::UNIX_EPOCH)
            .map(|value| value.as_secs())
            .unwrap_or(0);

        return modified <= since;
    }

    false
}

fn parse_range(raw: &str, size: u64) -> Result<(u64, u64), ()> {
    let raw = raw.trim();
    let Some(value) = raw.strip_prefix("bytes=") else {
        return Err(());
    };

    if value.contains(',') {
        return Err(());
    }

    let (start, end) = value.split_once('-').ok_or(())?;
    let start = start.trim();
    let end = end.trim();

    if start.is_empty() {
        if end.is_empty() || size == 0 {
            return Err(());
        }
        let suffix: u64 = end.parse().map_err(|_| ())?;
        if suffix == 0 {
            return Err(());
        }
        return Ok((size.saturating_sub(suffix), size - 1));
    }

    let start: u64 = start.parse().map_err(|_| ())?;
    if start >= size {
        return Err(());
    }

    let end = if end.is_empty() {
        size - 1
    } else {
        end.parse::<u64>().map_err(|_| ())?.min(size - 1)
    };

    if end < start {
        return Err(());
    }

    Ok((start, end))
}

#[cfg(test)]
mod tests {
    use super::log_field;

    #[test]
    fn audit_fields_escape_newlines_and_quotes() {
        let field = log_field("arquivo\nfalso login \"admin\"");

        assert!(
            !field.contains('\n'),
            "campo não pode quebrar a linha do log"
        );
        assert!(field.contains("\\n"));
        assert!(field.contains("\\\"admin\\\""));
    }
}
