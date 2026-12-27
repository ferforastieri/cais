//! Raízes, resolução segura de caminhos e listagem paginada.
//!
//! O cliente nunca informa um caminho absoluto nem escolhe um diretório por
//! identificador opaco: ele escolhe o nome de uma raiz configurada e um caminho
//! relativo. Tudo é canonicalizado e comparado com a raiz antes de abrir.
//!
//! A listagem é limitada por quantidade e tempo. O cursor é uma chave ordenada
//! (keyset), não um offset, então continua válido quando a pasta muda.

use std::{
    cmp::Ordering,
    collections::{HashMap, HashSet},
    fmt::Write,
    fs::{self, DirEntry as FsDirEntry, File, Metadata, ReadDir},
    io::{self, BufRead, BufReader, Read, Seek, SeekFrom, Write as IoWrite},
    os::unix::fs::OpenOptionsExt,
    path::{Component, Path, PathBuf},
    sync::{Arc, Mutex, OnceLock},
    time::{Duration, Instant, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::config::{Config, RootConfig};

/// Tamanho de página padrão da listagem.
pub const DEFAULT_PAGE_SIZE: usize = 100;
/// Maior página aceita; acima disso o cliente pede de novo com cursor.
pub const MAX_PAGE_SIZE: usize = 500;
/// Teto de entradas visitadas em uma varredura. A interface virtualiza 100 mil
/// entradas; cada página lê o diretório inteiro apenas por nome e metadados.
pub const MAX_SCAN_ENTRIES: usize = 100_000;
/// Teto de tempo de uma varredura. 100 mil nomes em disco local ficam abaixo
/// disso; o limite ainda evita uma pasta patológica prender o worker.
pub const SCAN_TIME_LIMIT: Duration = Duration::from_secs(5);
/// Linhas devolvidas por padrão na leitura de texto.
pub const DEFAULT_TEXT_PAGE_LINES: usize = 400;
/// Maior faixa de linhas aceita em uma leitura.
pub const MAX_TEXT_PAGE_LINES: usize = 200_000;
/// Bytes devolvidos por padrão na leitura de texto.
pub const DEFAULT_TEXT_PAGE_BYTES: usize = 256 * 1024;
/// Maior faixa de bytes aceita em uma leitura.
pub const MAX_TEXT_PAGE_BYTES: usize = 4 * 1024 * 1024;
const TEXT_SAMPLE_BYTES: usize = 8192;
const MAX_PATH_BYTES: usize = 4096;
const CURSOR_VERSION: u8 = 2;
/// Entradas mantidas no cache de hash por (dispositivo, inode, tamanho e mtime).
const HASH_CACHE_MAX_ENTRIES: usize = 256;

/// Atraso artificial para provar que a varredura roda fora do worker async.
#[cfg(test)]
pub(crate) static TEST_SCAN_DELAY_MS: std::sync::atomic::AtomicU64 =
    std::sync::atomic::AtomicU64::new(0);

/// Falha de caminho ou listagem sem detalhe interno.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BrowseError {
    /// Caminho relativo malformado ou tentativa de escape lexical.
    InvalidPath,
    /// Página, ordenação ou filtro inválidos.
    InvalidOptions,
    /// Cursor ausente, corrompido ou de outra ordenação.
    InvalidCursor,
    /// Caminho inexistente ou fora da raiz, com resposta uniforme.
    NotFound,
    /// Sem permissão para abrir o diretório ou ler metadados.
    PermissionDenied,
    /// O caminho existe, mas não é diretório.
    NotDirectory,
    /// A varredura passou do teto de entradas.
    TooManyEntries,
    /// A varredura passou do teto de tempo.
    TimeLimit,
    /// O cliente caiu e a varredura foi interrompida antes do fim.
    Cancelled,
    /// O caminho existe, mas é um diretório, não um arquivo.
    NotFile,
    /// A plataforma não permite confirmar o diretório aberto com segurança.
    UnsupportedPlatform,
}

/// Ordenação da listagem.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SortBy {
    Name,
    Size,
    Modified,
}

impl SortBy {
    pub fn parse(value: &str) -> Option<Self> {
        match value.trim().to_ascii_lowercase().as_str() {
            "name" | "nome" => Some(Self::Name),
            "size" | "tamanho" => Some(Self::Size),
            "modified" | "date" | "data" => Some(Self::Modified),
            _ => None,
        }
    }
}

/// Direção da ordenação.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SortOrder {
    Asc,
    Desc,
}

impl SortOrder {
    pub fn parse(value: &str) -> Option<Self> {
        match value.trim().to_ascii_lowercase().as_str() {
            "asc" => Some(Self::Asc),
            "desc" => Some(Self::Desc),
            _ => None,
        }
    }
}

/// Raiz exposta na API sem revelar o caminho absoluto do servidor.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct RootInfo {
    pub name: String,
    pub read_only: bool,
}

/// Tipo de entrada devolvido na listagem.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum EntryKind {
    File,
    Directory,
    Symlink,
    Other,
}

/// Metadados de uma entrada; nunca inclui o caminho absoluto.
#[derive(Debug, Clone, Serialize)]
pub struct Entry {
    pub name: String,
    /// Nome seguro para exibição: controles e bidi viram escapes visíveis.
    pub display_name: String,
    /// Verdadeiro para bytes inválidos ou caracteres invisíveis.
    pub unsafe_name: bool,
    #[serde(skip)]
    name_bytes: Vec<u8>,
    pub kind: EntryKind,
    pub size: u64,
    pub modified_ms: Option<i64>,
    pub hidden: bool,
}

/// Pedido de listagem já convertido pelo handler.
#[derive(Debug, Clone)]
pub struct ListOptions {
    pub path: String,
    pub cursor: Option<String>,
    pub limit: usize,
    pub sort: SortBy,
    pub order: SortOrder,
    pub extension: Option<String>,
}

/// Página de listagem.
#[derive(Debug, Clone, Serialize)]
pub struct DirectoryPage {
    pub root: String,
    pub read_only: bool,
    pub path: String,
    pub sort: SortBy,
    pub order: SortOrder,
    pub entries: Vec<Entry>,
    pub next_cursor: Option<String>,
}

/// Diretório já validado dentro de uma raiz.
#[derive(Debug, Clone)]
pub struct ResolvedDirectory {
    pub root_name: String,
    pub root_path: PathBuf,
    pub read_only: bool,
    pub canonical: PathBuf,
    pub relative: String,
    /// Caminho relativo do alvo depois de resolver symlinks e `..`.
    pub canonical_relative: String,
}

/// Arquivo já validado dentro de uma raiz.
#[derive(Debug, Clone)]
pub struct ResolvedFile {
    pub root_name: String,
    pub root_path: PathBuf,
    pub read_only: bool,
    pub canonical: PathBuf,
    pub relative: String,
    /// Caminho relativo do alvo depois de resolver symlinks e `..`.
    pub canonical_relative: String,
    pub size: u64,
}

/// Faixa de texto pedida, em linhas e bytes.
#[derive(Debug, Clone, Copy)]
pub struct TextWindow {
    pub start_line: usize,
    pub max_lines: usize,
    pub max_bytes: usize,
    /// Leitura completa para o editor. Só leitura completa devolve hash.
    pub full: bool,
}

impl Default for TextWindow {
    fn default() -> Self {
        Self {
            start_line: 1,
            max_lines: DEFAULT_TEXT_PAGE_LINES,
            max_bytes: DEFAULT_TEXT_PAGE_BYTES,
            full: false,
        }
    }
}

/// Conteúdo textual lido sem carregar o arquivo inteiro na resposta.
#[derive(Debug, Serialize)]
pub struct TextContent {
    pub path: String,
    pub size: u64,
    pub hash: Option<String>,
    pub encoding: String,
    pub binary: bool,
    pub editable: bool,
    pub read_only: bool,
    pub mime: String,
    pub content: Option<String>,
    pub start_line: usize,
    pub end_line: usize,
    pub total_lines: usize,
    pub truncated: bool,
    pub warnings: Vec<String>,
}

/// Resultado de uma gravação otimista.
#[derive(Debug, Serialize)]
pub struct SavedFile {
    pub path: String,
    pub size: u64,
    pub hash: String,
    pub total_lines: usize,
    pub modified_ms: Option<i64>,
}

/// Falha de leitura ou gravação de arquivo.
#[derive(Debug)]
pub enum FileError {
    Browse(BrowseError),
    NotFile,
    TooLarge {
        limit: u64,
        size: u64,
    },
    ReadOnly,
    /// Arquivo detectado como binário, UTF-16 ou sem UTF-8 válido.
    NotEditable {
        reason: &'static str,
    },
    /// Arquivo maior que a faixa completa de leitura do editor.
    TooManyLines {
        limit: usize,
    },
    Conflict {
        current_hash: Option<String>,
        current_size: u64,
    },
    /// O corpo é um trecho contíguo do arquivo atual, não uma edição completa.
    PartialSave {
        current_hash: String,
        current_size: u64,
    },
    Internal,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SampleEncoding {
    Utf8,
    Utf8Bom,
    Utf16Le,
    Utf16Be,
    Unknown,
    Binary,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct ScanLimits {
    max_entries: usize,
    time_limit: Duration,
}

impl Default for ScanLimits {
    fn default() -> Self {
        Self {
            max_entries: MAX_SCAN_ENTRIES,
            time_limit: SCAN_TIME_LIMIT,
        }
    }
}

/// Chave estável do cache de hash de leitura: mudança de conteúdo em geral
/// muda mtime e tamanho; inode evita reaproveitar a entrada de outro arquivo.
/// A gravação não usa este cache: ela recalcula o hash do descritor atual.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
struct HashCacheKey {
    size: u64,
    #[cfg(unix)]
    device: u64,
    #[cfg(unix)]
    inode: u64,
    #[cfg(unix)]
    modified: i64,
    #[cfg(unix)]
    modified_nsec: i64,
    #[cfg(not(unix))]
    modified_ms: Option<i64>,
}

static HASH_CACHE: OnceLock<Mutex<HashMap<HashCacheKey, String>>> = OnceLock::new();

#[cfg(test)]
static HASH_COMPUTATIONS: OnceLock<Mutex<HashMap<HashCacheKey, usize>>> = OnceLock::new();

fn hash_cache() -> &'static Mutex<HashMap<HashCacheKey, String>> {
    HASH_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn hash_cache_key(metadata: &Metadata) -> HashCacheKey {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;

        HashCacheKey {
            size: metadata.len(),
            device: metadata.dev(),
            inode: metadata.ino(),
            modified: metadata.mtime(),
            modified_nsec: metadata.mtime_nsec(),
        }
    }

    #[cfg(not(unix))]
    {
        HashCacheKey {
            size: metadata.len(),
            modified_ms: modified_ms(metadata),
        }
    }
}

fn cached_hash(metadata: &Metadata) -> Option<String> {
    hash_cache()
        .lock()
        .ok()?
        .get(&hash_cache_key(metadata))
        .cloned()
}

fn remember_hash(metadata: &Metadata, hash: &str) {
    let Ok(mut cache) = hash_cache().lock() else {
        return;
    };

    if cache.len() >= HASH_CACHE_MAX_ENTRIES {
        cache.clear();
    }

    cache.insert(hash_cache_key(metadata), hash.to_string());
}

#[cfg(test)]
fn record_hash_computation(metadata: &Metadata) {
    let computations = HASH_COMPUTATIONS.get_or_init(|| Mutex::new(HashMap::new()));
    if let Ok(mut counts) = computations.lock() {
        *counts.entry(hash_cache_key(metadata)).or_insert(0) += 1;
    }
}

#[cfg(not(test))]
fn record_hash_computation(_metadata: &Metadata) {}

#[cfg(test)]
pub(crate) fn hash_computations_for_tests(path: &Path) -> usize {
    let Ok(metadata) = fs::metadata(path) else {
        return 0;
    };
    HASH_COMPUTATIONS
        .get()
        .and_then(|counts| counts.lock().ok())
        .and_then(|counts| counts.get(&hash_cache_key(&metadata)).copied())
        .unwrap_or(0)
}

/// Forma serializada do cursor. O nome vai em hexadecimal para preservar
/// bytes que não são UTF-8 válido.
#[derive(Debug, Serialize, Deserialize)]
struct CursorWire {
    version: u8,
    sort: SortBy,
    order: SortOrder,
    name_hex: String,
    size: u64,
    modified_ms: Option<i64>,
}

/// Cursor já decodificado, comparável em bytes com o nome real da entrada.
#[derive(Debug)]
struct Cursor {
    name: Vec<u8>,
    size: u64,
    modified_ms: Option<i64>,
}

/// Lista as raízes configuradas, sem caminhos.
pub fn roots(config: &Config) -> Vec<RootInfo> {
    config
        .roots
        .iter()
        .map(|root| RootInfo {
            name: root.name.clone(),
            read_only: root.read_only,
        })
        .collect()
}

/// Resolve o diretório pedido e confirma que o alvo canonical está na raiz.
///
/// Caminho inexistente, symlink para fora e alvo removido devolvem o mesmo
/// `NotFound`; erro de permissão vira `PermissionDenied`.
pub fn resolve_directory(
    config: &Config,
    root_name: &str,
    raw_path: &str,
) -> Result<ResolvedDirectory, BrowseError> {
    let root = find_root(config, root_name)?;
    let relative = clean_relative(raw_path)?;
    let canonical = resolve_canonical(root, &relative)?;

    if !fs::metadata(&canonical).map_err(map_io)?.is_dir() {
        return Err(BrowseError::NotDirectory);
    }

    let canonical_relative =
        display_relative(canonical.strip_prefix(&root.path).unwrap_or(Path::new("")));
    Ok(ResolvedDirectory {
        root_name: root.name.clone(),
        root_path: root.path.clone(),
        read_only: root.read_only,
        canonical,
        relative: display_relative(&relative),
        canonical_relative,
    })
}

/// Canonicaliza um caminho relativo e confirma que o alvo fica dentro da raiz.
fn resolve_canonical(root: &RootConfig, relative: &Path) -> Result<PathBuf, BrowseError> {
    let candidate = root.path.join(relative);
    let canonical = match fs::canonicalize(&candidate) {
        Ok(canonical) => canonical,
        Err(error) if error.kind() == io::ErrorKind::PermissionDenied => {
            // Um symlink externo cujo alvo não pode ser lido também falha com
            // EACCES. Se o alvo lexical sai da raiz, o erro uniforme é 404.
            if escapes_root_lexically(&root.path, relative) {
                return Err(BrowseError::NotFound);
            }

            return Err(BrowseError::PermissionDenied);
        }
        Err(error) => return Err(map_io(error)),
    };

    if !canonical.starts_with(&root.path) {
        return Err(BrowseError::NotFound);
    }

    Ok(canonical)
}

/// Resolve um arquivo existente dentro da raiz escolhida.
pub fn resolve_file(
    config: &Config,
    root_name: &str,
    raw_path: &str,
) -> Result<ResolvedFile, FileError> {
    let root = find_root(config, root_name).map_err(FileError::Browse)?;
    let relative = clean_relative(raw_path).map_err(FileError::Browse)?;

    if relative.as_os_str().is_empty() {
        return Err(FileError::NotFile);
    }

    let canonical = resolve_canonical(root, &relative).map_err(FileError::Browse)?;
    let metadata = fs::metadata(&canonical).map_err(map_file_io)?;

    if !metadata.is_file() {
        return Err(FileError::NotFile);
    }

    let canonical_relative =
        display_relative(canonical.strip_prefix(&root.path).unwrap_or(Path::new("")));
    Ok(ResolvedFile {
        root_name: root.name.clone(),
        root_path: root.path.clone(),
        read_only: root.read_only,
        canonical,
        relative: display_relative(&relative),
        canonical_relative,
        size: metadata.len(),
    })
}

/// Lê uma faixa de linhas e, só na leitura completa, devolve o hash SHA-256.
///
/// Leitura paginada é somente leitura: o hash só é emitido quando a resposta
/// contém o arquivo inteiro, para que um PUT nunca seja montado a partir de um
/// trecho. Leituras completas reaproveitam o hash em cache por metadados.
pub fn read_text_file(
    config: &Config,
    root_name: &str,
    raw_path: &str,
    window: TextWindow,
    size_limit: u64,
) -> Result<TextContent, FileError> {
    let resolved = resolve_file(config, root_name, raw_path)?;
    let mime = mime_for(&resolved.relative);
    let mut file =
        open_file(&resolved.root_path, &resolved.canonical).map_err(FileError::Browse)?;
    let metadata = file.metadata().map_err(map_file_io)?;
    let size = metadata.len();

    if size > size_limit {
        return Err(FileError::TooLarge {
            limit: size_limit,
            size,
        });
    }

    let cached = if window.full {
        cached_hash(&metadata)
    } else {
        None
    };

    let sample_len =
        usize::try_from(size.min(TEXT_SAMPLE_BYTES as u64)).unwrap_or(TEXT_SAMPLE_BYTES);
    let mut sample = vec![0u8; sample_len];
    if sample_len > 0 {
        file.read_exact(&mut sample).map_err(map_file_io)?;
    }
    let encoding = classify_sample(&sample);

    if encoding == SampleEncoding::Binary {
        let hash = if window.full {
            cached_hash(&metadata).or_else(|| {
                record_hash_computation(&metadata);
                let hash = hash_open_file(&mut file).ok()?;
                remember_hash(&metadata, &hash);
                Some(hash)
            })
        } else {
            None
        };

        return Ok(TextContent {
            path: resolved.relative,
            size,
            hash,
            encoding: "binario".to_string(),
            binary: true,
            editable: false,
            read_only: resolved.read_only,
            mime,
            content: None,
            start_line: window.start_line,
            end_line: window.start_line.saturating_sub(1),
            total_lines: 0,
            truncated: false,
            warnings: vec![
                "arquivo binário: o conteúdo não é mostrado como texto; use o preview de mídia ou baixe o arquivo"
                    .to_string(),
            ],
        });
    }

    file.seek(SeekFrom::Start(0)).map_err(map_file_io)?;

    if matches!(encoding, SampleEncoding::Utf16Le | SampleEncoding::Utf16Be) {
        let mut bytes = Vec::with_capacity(usize::try_from(size).unwrap_or(0));
        file.read_to_end(&mut bytes).map_err(map_file_io)?;
        let (text, warning) = decode_utf16(&bytes, encoding);
        let windowed = window_decoded_text(&text, window);
        let truncated = windowed.end_line < windowed.total_lines || windowed.byte_limited;
        let (start_line, end_line) = if windowed.end_line < window.start_line {
            (windowed.total_lines.saturating_add(1), windowed.total_lines)
        } else {
            (window.start_line, windowed.end_line)
        };
        let hash = if window.full && !truncated {
            if let Some(cached) = cached {
                Some(cached)
            } else {
                record_hash_computation(&metadata);
                let hash = hash_bytes(&bytes);
                remember_hash(&metadata, &hash);
                Some(hash)
            }
        } else {
            None
        };
        let mut warnings = vec![
            "edição desabilitada para UTF-16; converta o arquivo para UTF-8 antes de editar"
                .to_string(),
        ];
        if let Some(warning) = warning {
            warnings.push(warning);
        }
        if windowed.byte_limited {
            warnings.push("trecho limitado pelo teto de bytes".to_string());
        }
        if window.full && truncated {
            warnings.push(
                "arquivo truncado no limite de linhas ou bytes; a edição completa está desabilitada"
                    .to_string(),
            );
        }

        return Ok(TextContent {
            path: resolved.relative,
            size,
            hash,
            encoding: encoding_label(encoding).to_string(),
            binary: false,
            editable: false,
            read_only: resolved.read_only,
            mime,
            content: Some(windowed.content),
            start_line,
            end_line,
            total_lines: windowed.total_lines,
            truncated,
            warnings,
        });
    }

    let mut reader = BufReader::new(file);
    let mut hasher = if window.full && cached.is_none() {
        Some(Sha256::new())
    } else {
        None
    };
    let mut line = Vec::new();
    let mut total_lines = 0usize;
    let mut end_line = window.start_line.saturating_sub(1);
    let mut included = 0usize;
    let mut content = String::new();
    let mut byte_limited = false;
    let mut invalid_utf8 = false;

    loop {
        line.clear();
        let read = reader.read_until(b'\n', &mut line).map_err(map_file_io)?;
        if read == 0 {
            break;
        }

        if let Some(hasher) = &mut hasher {
            hasher.update(&line);
        }
        total_lines += 1;

        if total_lines < window.start_line || byte_limited || included >= window.max_lines {
            continue;
        }

        // A validação de UTF-8 cobre a leitura completa mesmo quando o
        // conteúdo visível já parou no teto de linhas.
        if window.full && std::str::from_utf8(&line).is_err() {
            invalid_utf8 = true;
        }

        let mut bytes: &[u8] = &line;
        if total_lines == 1
            && encoding == SampleEncoding::Utf8Bom
            && bytes.starts_with(&[0xEF, 0xBB, 0xBF])
        {
            bytes = &bytes[3..];
        }

        let decoded = String::from_utf8_lossy(bytes);
        if matches!(decoded, std::borrow::Cow::Owned(_)) {
            invalid_utf8 = true;
        }
        let decoded = decoded.into_owned();

        if content.len().saturating_add(decoded.len()) > window.max_bytes {
            let remaining = window.max_bytes.saturating_sub(content.len());
            let mut cut = remaining.min(decoded.len());
            while cut > 0 && !decoded.is_char_boundary(cut) {
                cut -= 1;
            }
            content.push_str(&decoded[..cut]);
            end_line = total_lines;
            included += 1;
            byte_limited = true;
            continue;
        }

        content.push_str(&decoded);
        end_line = total_lines;
        included += 1;
    }

    let truncated = end_line < total_lines || byte_limited;
    let (start_line, end_line) = if end_line < window.start_line {
        // Faixa pedida depois do fim: devolve vazio com metadados coerentes,
        // em vez de um intervalo invertido.
        (total_lines.saturating_add(1), total_lines)
    } else {
        (window.start_line, end_line)
    };
    let hash = if window.full && !truncated {
        if let Some(cached) = cached {
            Some(cached)
        } else {
            record_hash_computation(&metadata);
            let hash = format!(
                "sha256:{}",
                hex_encode(&hasher.expect("hash completo").finalize())
            );
            remember_hash(&metadata, &hash);
            Some(hash)
        }
    } else {
        None
    };
    let mut warnings = Vec::new();
    let encoding_label = if invalid_utf8 || encoding == SampleEncoding::Unknown {
        warnings.push(
            "codificação não reconhecida como UTF-8; caracteres inválidos aparecem como �"
                .to_string(),
        );
        warnings.push(
            "edição desabilitada para codificação não UTF-8; converta o arquivo antes de editar"
                .to_string(),
        );
        "nao-utf8"
    } else {
        encoding_label(encoding)
    };
    if byte_limited {
        warnings.push("trecho limitado pelo teto de bytes".to_string());
    }
    if window.full && truncated {
        warnings.push(
            "arquivo truncado no limite de linhas ou bytes; a edição completa está desabilitada"
                .to_string(),
        );
    }
    let editable =
        !resolved.read_only && encoding_label == "utf-8" && !invalid_utf8 && hash.is_some();

    Ok(TextContent {
        path: resolved.relative,
        size,
        hash,
        encoding: encoding_label.to_string(),
        binary: false,
        editable,
        read_only: resolved.read_only,
        mime,
        content: Some(content),
        start_line,
        end_line,
        total_lines,
        truncated,
        warnings,
    })
}

/// Opções da gravação de texto.
#[derive(Debug, Clone, Copy)]
pub struct SaveOptions {
    pub size_limit: u64,
    pub allow_non_utf8: bool,
    pub allow_partial: bool,
}

/// Grava o conteúdo inteiro apenas se o hash atual bater com `if_match`.
///
/// A escrita usa um arquivo temporário 0600 no mesmo diretório, copia dono,
/// modo, ACL e xattrs do original e só então renomeia. O conteúdo novo nunca
/// fica legível por outros antes do rename.
pub fn save_text_file(
    config: &Config,
    root_name: &str,
    raw_path: &str,
    if_match: &str,
    content: &str,
    options: SaveOptions,
) -> Result<SavedFile, FileError> {
    let SaveOptions {
        size_limit,
        allow_non_utf8,
        allow_partial,
    } = options;
    let resolved = resolve_file(config, root_name, raw_path)?;

    if resolved.read_only {
        return Err(FileError::ReadOnly);
    }

    let new_size = content.len() as u64;
    if new_size > size_limit {
        return Err(FileError::TooLarge {
            limit: size_limit,
            size: new_size,
        });
    }

    let mut file =
        open_file(&resolved.root_path, &resolved.canonical).map_err(FileError::Browse)?;
    let metadata = file.metadata().map_err(map_file_io)?;

    if metadata.len() > size_limit {
        return Err(FileError::TooLarge {
            limit: size_limit,
            size: metadata.len(),
        });
    }

    let sample_len =
        usize::try_from(metadata.len().min(TEXT_SAMPLE_BYTES as u64)).unwrap_or(TEXT_SAMPLE_BYTES);
    let mut sample = vec![0u8; sample_len];
    if sample_len > 0 {
        file.read_exact(&mut sample).map_err(map_file_io)?;
    }
    let encoding = classify_sample(&sample);

    if !allow_non_utf8 {
        match encoding {
            SampleEncoding::Binary => {
                return Err(FileError::NotEditable {
                    reason: "arquivo binário: a gravação de texto foi recusada; use encoding=utf-8 para converter explicitamente",
                });
            }
            SampleEncoding::Utf16Le | SampleEncoding::Utf16Be => {
                return Err(FileError::NotEditable {
                    reason: "arquivo UTF-16: converta para UTF-8 ou envie encoding=utf-8 explicitamente",
                });
            }
            _ => {}
        }
    }

    file.seek(SeekFrom::Start(0)).map_err(map_file_io)?;
    // O If-Match nunca usa o cache: tamanho e mtime podem ser restaurados por
    // fora, e um hash velho aqui deixaria a gravação sobrescrever conteúdo novo
    // em silêncio. O cache continua valendo apenas para leitura de metadados.
    let check_partial = !allow_partial && (content.len() as u64) < metadata.len();
    let inspected = inspect_open_file(&mut file, None, check_partial).map_err(map_file_io)?;
    record_hash_computation(&metadata);

    if !allow_non_utf8 && (!inspected.valid_utf8 || encoding == SampleEncoding::Unknown) {
        return Err(FileError::NotEditable {
            reason: "arquivo sem UTF-8 válido: a gravação de texto foi recusada; converta o arquivo ou envie encoding=utf-8 explicitamente",
        });
    }

    if !allow_non_utf8 && inspected.line_count > MAX_TEXT_PAGE_LINES {
        return Err(FileError::TooManyLines {
            limit: MAX_TEXT_PAGE_LINES,
        });
    }

    let current_hash = inspected.hash;
    if current_hash != if_match {
        return Err(FileError::Conflict {
            current_hash: Some(current_hash),
            current_size: metadata.len(),
        });
    }

    if !allow_partial
        && inspected.valid_utf8
        && let Some(old_bytes) = &inspected.bytes
    {
        let old_text = std::str::from_utf8(old_bytes).unwrap_or_default();
        if is_partial_line_slice(old_text, content) {
            return Err(FileError::PartialSave {
                current_hash,
                current_size: metadata.len(),
            });
        }
    }

    let parent = resolved.canonical.parent().ok_or(FileError::Internal)?;
    let mut temporary = private_temp_file(parent).map_err(|_| FileError::Internal)?;
    observe_temp_mode(temporary.path(), "criado", temporary.as_file());

    temporary
        .write_all(content.as_bytes())
        .map_err(|_| FileError::Internal)?;
    temporary
        .as_file()
        .sync_all()
        .map_err(|_| FileError::Internal)?;
    observe_temp_mode(temporary.path(), "conteudo", temporary.as_file());

    preserve_ownership(&metadata, temporary.as_file());
    copy_extended_attributes(&file, temporary.as_file());
    observe_temp_mode(temporary.path(), "atributos", temporary.as_file());

    temporary
        .as_file()
        .sync_all()
        .map_err(|_| FileError::Internal)?;
    verify_file_descriptor(&resolved.root_path, temporary.as_file())
        .map_err(|_| FileError::Internal)?;

    let current_metadata = fs::symlink_metadata(&resolved.canonical).map_err(map_file_io)?;
    if !same_file_metadata(&metadata, &current_metadata) {
        return Err(FileError::Conflict {
            current_hash: hash_path(&resolved.root_path, &resolved.canonical),
            current_size: current_metadata.len(),
        });
    }

    // O modo final entra só depois de todo o conteúdo e todos os atributos;
    // até aqui o temporário fica 0600 e ilegível para outros usuários.
    if let Err(error) = temporary.as_file().set_permissions(metadata.permissions()) {
        tracing::warn!(
            motivo = %error,
            "não foi possível aplicar o modo original; confira as permissões do arquivo gravado"
        );
    }
    observe_temp_mode(temporary.path(), "antes_do_rename", temporary.as_file());
    temporary
        .as_file()
        .sync_all()
        .map_err(|_| FileError::Internal)?;

    temporary.persist(&resolved.canonical).map_err(|error| {
        tracing::error!(error = %error.error, "falha ao substituir o arquivo gravado");
        FileError::Internal
    })?;

    let saved_hash = hash_bytes(content.as_bytes());
    let saved_metadata = fs::metadata(&resolved.canonical).ok();
    if let Some(saved_metadata) = &saved_metadata {
        remember_hash(saved_metadata, &saved_hash);
    }

    Ok(SavedFile {
        path: resolved.relative,
        size: new_size,
        hash: saved_hash,
        total_lines: count_text_lines(content),
        modified_ms: saved_metadata.as_ref().and_then(modified_ms),
    })
}

/// Um corpo que é exatamente um intervalo de linhas do arquivo atual é quase
/// sempre uma faixa salva por engano. A gravação legítima que remove um bloco
/// inteiro confirma com `allow_partial`.
fn is_partial_line_slice(old: &str, new: &str) -> bool {
    if new.len() >= old.len() {
        return false;
    }

    if new.is_empty() {
        return !old.is_empty();
    }

    let Some(position) = old.find(new) else {
        return false;
    };
    let end = position + new.len();
    let starts_at_line = position == 0 || old.as_bytes()[position - 1] == b'\n';
    let ends_at_line = end == old.len() || old.as_bytes()[end] == b'\n' || new.ends_with('\n');

    starts_at_line && ends_at_line
}

/// Inspeciona o arquivo inteiro em uma passada: hash, contagem de linhas e
/// validade UTF-8. O hash sai do cache quando os metadados não mudaram.
struct InspectedFile {
    hash: String,
    line_count: usize,
    valid_utf8: bool,
    /// Conteúdo original quando a checagem de trecho parcial precisa dele.
    bytes: Option<Vec<u8>>,
}

fn inspect_open_file(
    file: &mut File,
    cached: Option<String>,
    keep_bytes: bool,
) -> io::Result<InspectedFile> {
    file.seek(SeekFrom::Start(0))?;
    let mut reader = BufReader::new(file);
    let mut hasher = if cached.is_none() {
        Some(Sha256::new())
    } else {
        None
    };
    let mut line = Vec::new();
    let mut line_count = 0usize;
    let mut valid_utf8 = true;
    let mut bytes = keep_bytes.then(Vec::new);

    loop {
        line.clear();
        let read = reader.read_until(b'\n', &mut line)?;
        if read == 0 {
            break;
        }

        line_count += 1;
        if valid_utf8 && std::str::from_utf8(&line).is_err() {
            valid_utf8 = false;
        }
        if let Some(hasher) = &mut hasher {
            hasher.update(&line);
        }
        if let Some(bytes) = &mut bytes {
            bytes.extend_from_slice(&line);
        }
    }

    let hash = match cached {
        Some(hash) => hash,
        None => format!(
            "sha256:{}",
            hex_encode(&hasher.expect("hash computado").finalize())
        ),
    };

    Ok(InspectedFile {
        hash,
        line_count,
        valid_utf8,
        bytes,
    })
}

fn private_temp_file(parent: &Path) -> io::Result<tempfile::NamedTempFile> {
    let temporary = tempfile::Builder::new()
        .prefix(".cais-save-")
        .tempfile_in(parent)?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;

        temporary
            .as_file()
            .set_permissions(fs::Permissions::from_mode(0o600))?;
    }

    Ok(temporary)
}

#[cfg(test)]
type TempModeLog = Mutex<Vec<(PathBuf, &'static str, u32)>>;

#[cfg(test)]
fn temp_mode_log() -> &'static TempModeLog {
    static LOG: OnceLock<TempModeLog> = OnceLock::new();
    LOG.get_or_init(|| Mutex::new(Vec::new()))
}

/// Registra o modo real do temporário em cada etapa para o teste de vazamento.
#[cfg(test)]
fn observe_temp_mode(path: &Path, stage: &'static str, file: &File) {
    use std::os::unix::fs::PermissionsExt;

    let Ok(metadata) = file.metadata() else {
        return;
    };
    let Ok(mut log) = temp_mode_log().lock() else {
        return;
    };
    log.push((
        path.to_path_buf(),
        stage,
        metadata.permissions().mode() & 0o777,
    ));
}

#[cfg(not(test))]
fn observe_temp_mode(_path: &Path, _stage: &'static str, _file: &File) {}

#[cfg(test)]
pub(crate) fn temp_mode_observations_for_tests(parent: &Path) -> Vec<(&'static str, u32)> {
    let Ok(log) = temp_mode_log().lock() else {
        return Vec::new();
    };

    log.iter()
        .filter(|(path, _, _)| path.parent() == Some(parent))
        .map(|(_, stage, mode)| (*stage, *mode))
        .collect()
}

/// Aplica dono e grupo pelo descritor. Devolve o erro em vez de só logar,
/// para que a sobrescrita possa ser recusada quando a preservação falhar.
pub(crate) fn preserve_ownership_checked(metadata: &Metadata, file: &File) -> io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::fd::AsRawFd;
        use std::os::unix::fs::MetadataExt;

        let result = unsafe { libc::fchown(file.as_raw_fd(), metadata.uid(), metadata.gid()) };
        if result != 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }

    #[cfg(not(unix))]
    {
        let _ = (metadata, file);
        Ok(())
    }
}

pub(crate) fn preserve_ownership(metadata: &Metadata, file: &File) {
    #[cfg(unix)]
    {
        use std::os::fd::AsRawFd;
        use std::os::unix::fs::MetadataExt;

        let result = unsafe { libc::fchown(file.as_raw_fd(), metadata.uid(), metadata.gid()) };

        if result != 0 {
            let error = io::Error::last_os_error();
            tracing::warn!(
                motivo = %error,
                "não foi possível preservar dono do arquivo; o destino ficou com o usuário do processo"
            );
        }
    }

    #[cfg(not(unix))]
    {
        let _ = (metadata, file);
    }
}

/// Lê ACL e xattrs comuns (`user.*`) que podem ser preservados sem elevar
/// privilégio. Atributos de segurança (`security.*`) ficam de fora de
/// propósito: copiá-los poderia conceder capacidades ao arquivo novo.
#[cfg(target_os = "linux")]
pub(crate) fn snapshot_preservable_xattrs(file: &File) -> io::Result<Vec<(Vec<u8>, Vec<u8>)>> {
    use std::os::fd::AsRawFd;

    let fd = file.as_raw_fd();
    let size = unsafe { libc::flistxattr(fd, std::ptr::null_mut(), 0) };
    if size < 0 {
        let error = io::Error::last_os_error();
        if error.raw_os_error() == Some(libc::ENOTSUP) {
            return Ok(Vec::new());
        }
        return Err(error);
    }
    if size == 0 {
        return Ok(Vec::new());
    }

    let mut names = vec![0u8; usize::try_from(size).unwrap_or(0)];
    let written = unsafe { libc::flistxattr(fd, names.as_mut_ptr().cast(), names.len()) };
    if written < 0 {
        return Err(io::Error::last_os_error());
    }
    names.truncate(usize::try_from(written).unwrap_or(0));

    let mut attributes = Vec::new();
    for name in names
        .split(|byte| *byte == 0)
        .filter(|name| !name.is_empty())
    {
        if !is_preservable_xattr(name) {
            tracing::debug!(
                atributo = %String::from_utf8_lossy(name),
                "xattr não será copiado por poder elevar privilégio"
            );
            continue;
        }
        let name_c = std::ffi::CString::new(name).map_err(|_| {
            io::Error::new(io::ErrorKind::InvalidInput, "nome de xattr com byte nulo")
        })?;
        let size = unsafe { libc::fgetxattr(fd, name_c.as_ptr(), std::ptr::null_mut(), 0) };
        if size < 0 {
            return Err(io::Error::last_os_error());
        }
        let mut value = vec![0u8; usize::try_from(size).unwrap_or(0)];
        if size > 0 {
            let read = unsafe {
                libc::fgetxattr(fd, name_c.as_ptr(), value.as_mut_ptr().cast(), value.len())
            };
            if read < 0 {
                return Err(io::Error::last_os_error());
            }
            value.truncate(usize::try_from(read).unwrap_or(0));
        }
        attributes.push((name.to_vec(), value));
    }

    Ok(attributes)
}

#[cfg(target_os = "linux")]
fn is_preservable_xattr(name: &[u8]) -> bool {
    name == b"system.posix_acl_access"
        || name == b"system.posix_acl_default"
        || name.starts_with(b"user.")
}

/// Aplica ACL e xattrs comuns capturados antes da substituição.
#[cfg(target_os = "linux")]
pub(crate) fn apply_preservable_xattrs(
    file: &File,
    attributes: &[(Vec<u8>, Vec<u8>)],
) -> io::Result<()> {
    use std::os::fd::AsRawFd;

    let fd = file.as_raw_fd();
    for (name, value) in attributes {
        let name = std::ffi::CString::new(name.as_slice()).map_err(|_| {
            io::Error::new(io::ErrorKind::InvalidInput, "nome de xattr com byte nulo")
        })?;
        let written =
            unsafe { libc::fsetxattr(fd, name.as_ptr(), value.as_ptr().cast(), value.len(), 0) };
        if written != 0 {
            return Err(io::Error::last_os_error());
        }
    }
    Ok(())
}

#[cfg(not(target_os = "linux"))]
pub(crate) fn snapshot_preservable_xattrs(_file: &File) -> io::Result<Vec<(Vec<u8>, Vec<u8>)>> {
    Ok(Vec::new())
}

#[cfg(not(target_os = "linux"))]
pub(crate) fn apply_preservable_xattrs(
    _file: &File,
    _attributes: &[(Vec<u8>, Vec<u8>)],
) -> io::Result<()> {
    Ok(())
}

/// Copia ACLs e xattrs pelo descritor aberto, para não seguir outro caminho
/// entre a leitura do original e a escrita no temporário.
#[cfg(target_os = "linux")]
pub(crate) fn copy_extended_attributes(original: &File, temporary: &File) {
    use std::os::fd::AsRawFd;

    let source = original.as_raw_fd();
    let destination = temporary.as_raw_fd();

    let size = unsafe { libc::flistxattr(source, std::ptr::null_mut(), 0) };
    if size < 0 {
        let error = io::Error::last_os_error();
        tracing::warn!(motivo = %error, "não foi possível listar xattrs do arquivo original");
        return;
    }
    if size == 0 {
        return;
    }

    let mut names = vec![0u8; usize::try_from(size).unwrap_or(0)];
    let written = unsafe { libc::flistxattr(source, names.as_mut_ptr().cast(), names.len()) };
    if written < 0 {
        let error = io::Error::last_os_error();
        tracing::warn!(motivo = %error, "não foi possível ler a lista de xattrs do arquivo original");
        return;
    }
    names.truncate(usize::try_from(written).unwrap_or(0));

    for name in names
        .split(|byte| *byte == 0)
        .filter(|name| !name.is_empty())
    {
        copy_one_xattr(source, destination, name);
    }
}

#[cfg(target_os = "linux")]
fn copy_one_xattr(source: std::os::fd::RawFd, destination: std::os::fd::RawFd, name: &[u8]) {
    let Ok(name) = std::ffi::CString::new(name) else {
        tracing::warn!("nome de xattr com byte nulo; atributo ignorado");
        return;
    };
    let name_ptr = name.as_ptr();
    let size = unsafe { libc::fgetxattr(source, name_ptr, std::ptr::null_mut(), 0) };
    if size < 0 {
        let error = io::Error::last_os_error();
        tracing::warn!(
            atributo = %name.to_string_lossy(),
            motivo = %error,
            "não foi possível ler xattr; o arquivo gravado pode perder esse atributo"
        );
        return;
    }

    let mut value = vec![0u8; usize::try_from(size).unwrap_or(0)];
    if size > 0 {
        let read =
            unsafe { libc::fgetxattr(source, name_ptr, value.as_mut_ptr().cast(), value.len()) };
        if read < 0 {
            let error = io::Error::last_os_error();
            tracing::warn!(
                atributo = %name.to_string_lossy(),
                motivo = %error,
                "não foi possível ler xattr; o arquivo gravado pode perder esse atributo"
            );
            return;
        }
        value.truncate(usize::try_from(read).unwrap_or(0));
    }

    let written =
        unsafe { libc::fsetxattr(destination, name_ptr, value.as_ptr().cast(), value.len(), 0) };
    if written < 0 {
        let error = io::Error::last_os_error();
        tracing::warn!(
            atributo = %name.to_string_lossy(),
            motivo = %error,
            "não foi possível copiar xattr; o arquivo gravado pode perder esse atributo"
        );
    }
}

#[cfg(not(target_os = "linux"))]
pub(crate) fn copy_extended_attributes(original: &File, temporary: &File) {
    let _ = (original, temporary);
    tracing::warn!("cópia de ACL e xattrs exige Linux; o arquivo gravado pode perder atributos");
}

/// Copia só ACL e xattrs comuns; atributos `security.*` nunca são replicados,
/// para uma cópia não herdar capabilities nem elevar privilégio.
pub(crate) fn copy_preservable_attributes(original: &File, temporary: &File) {
    match snapshot_preservable_xattrs(original) {
        Ok(attributes) => {
            if let Err(error) = apply_preservable_xattrs(temporary, &attributes) {
                tracing::warn!(
                    motivo = %error,
                    "não foi possível copiar ACL/xattrs; a cópia pode perder atributos"
                );
            }
        }
        Err(error) => tracing::warn!(
            motivo = %error,
            "não foi possível ler ACL/xattrs; a cópia pode perder atributos"
        ),
    }
}

/// Lê o `mnt_id` de um descritor em `/proc/self/fdinfo`.
///
/// Comparar o id de mount de pai e filho pega bind mount com o mesmo `st_dev`,
/// que a comparação de dispositivo não distingue.
pub(crate) fn descriptor_mount_id(file: &File) -> io::Result<Option<u64>> {
    use std::os::fd::AsRawFd;

    let path = Path::new("/proc/self/fdinfo").join(file.as_raw_fd().to_string());
    let contents = fs::read_to_string(path)?;
    for line in contents.lines() {
        if let Some(raw) = line.strip_prefix("mnt_id:") {
            return Ok(raw.trim().parse().ok());
        }
    }
    Ok(None)
}

fn hash_open_file(file: &mut File) -> io::Result<String> {
    file.seek(SeekFrom::Start(0))?;
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 64 * 1024];

    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }

    Ok(format!("sha256:{}", hex_encode(&hasher.finalize())))
}

fn hash_path(root: &Path, path: &Path) -> Option<String> {
    let mut file = open_file(root, path).ok()?;
    hash_open_file(&mut file).ok()
}

fn hash_bytes(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    format!("sha256:{}", hex_encode(&hasher.finalize()))
}

/// Conta linhas como a leitura: cada registro terminado por `\n` mais um
/// registro final sem quebra. String vazia tem zero linhas.
fn count_text_lines(text: &str) -> usize {
    if text.is_empty() {
        return 0;
    }

    let newlines = text.bytes().filter(|byte| *byte == b'\n').count();
    newlines + usize::from(!text.ends_with('\n'))
}

fn same_file_metadata(left: &Metadata, right: &Metadata) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;

        left.dev() == right.dev()
            && left.ino() == right.ino()
            && left.len() == right.len()
            && left.mtime() == right.mtime()
            && left.mtime_nsec() == right.mtime_nsec()
            && left.ctime() == right.ctime()
            && left.ctime_nsec() == right.ctime_nsec()
    }

    #[cfg(not(unix))]
    {
        left.len() == right.len() && left.modified().ok() == right.modified().ok()
    }
}

fn mime_for(path: &str) -> String {
    mime_guess::from_path(path)
        .first_or_octet_stream()
        .to_string()
}

fn classify_sample(sample: &[u8]) -> SampleEncoding {
    if sample.starts_with(&[0xEF, 0xBB, 0xBF]) {
        return SampleEncoding::Utf8Bom;
    }
    if sample.starts_with(&[0xFF, 0xFE]) {
        return SampleEncoding::Utf16Le;
    }
    if sample.starts_with(&[0xFE, 0xFF]) {
        return SampleEncoding::Utf16Be;
    }

    if sample.contains(&0) {
        return SampleEncoding::Binary;
    }

    let control = sample
        .iter()
        .filter(|byte| {
            let byte = **byte;
            (byte < 0x09 || (0x0E..0x20).contains(&byte)) && byte != b'\n' && byte != b'\r'
        })
        .count();

    if !sample.is_empty() && control * 100 / sample.len() > 30 {
        return SampleEncoding::Binary;
    }

    match std::str::from_utf8(sample) {
        Ok(_) => SampleEncoding::Utf8,
        Err(error) if error.error_len().is_none() => SampleEncoding::Utf8,
        Err(_) => SampleEncoding::Unknown,
    }
}

fn encoding_label(encoding: SampleEncoding) -> &'static str {
    match encoding {
        SampleEncoding::Utf8 | SampleEncoding::Utf8Bom => "utf-8",
        SampleEncoding::Utf16Le => "utf-16le",
        SampleEncoding::Utf16Be => "utf-16be",
        SampleEncoding::Unknown => "nao-utf8",
        SampleEncoding::Binary => "binario",
    }
}

fn decode_utf16(bytes: &[u8], encoding: SampleEncoding) -> (String, Option<String>) {
    let bytes = if bytes.starts_with(&[0xFF, 0xFE]) || bytes.starts_with(&[0xFE, 0xFF]) {
        &bytes[2..]
    } else {
        bytes
    };
    let mut units = Vec::with_capacity(bytes.len() / 2);
    let (chunks, remainder) = bytes.as_chunks::<2>();

    for chunk in chunks {
        units.push(match encoding {
            SampleEncoding::Utf16Le => u16::from_le_bytes(*chunk),
            _ => u16::from_be_bytes(*chunk),
        });
    }

    let text = String::from_utf16_lossy(&units);
    let warning = if remainder.is_empty() {
        None
    } else {
        Some("o arquivo UTF-16 terminou com um byte solto; o último byte foi ignorado".to_string())
    };

    (text, warning)
}

struct WindowedText {
    content: String,
    end_line: usize,
    total_lines: usize,
    byte_limited: bool,
}

fn window_decoded_text(text: &str, window: TextWindow) -> WindowedText {
    let mut content = String::new();
    let mut total_lines = 0usize;
    let mut end_line = window.start_line.saturating_sub(1);
    let mut included = 0usize;
    let mut byte_limited = false;

    for part in text.split_inclusive('\n') {
        total_lines += 1;

        if total_lines < window.start_line || byte_limited || included >= window.max_lines {
            continue;
        }

        if content.len().saturating_add(part.len()) > window.max_bytes {
            let remaining = window.max_bytes.saturating_sub(content.len());
            let mut cut = remaining.min(part.len());
            while cut > 0 && !part.is_char_boundary(cut) {
                cut -= 1;
            }
            content.push_str(&part[..cut]);
            end_line = total_lines;
            included += 1;
            byte_limited = true;
            continue;
        }

        content.push_str(part);
        end_line = total_lines;
        included += 1;
    }

    WindowedText {
        content,
        end_line,
        total_lines,
        byte_limited,
    }
}

fn map_file_io(error: io::Error) -> FileError {
    FileError::Browse(map_io(error))
}

/// Quantas páginas uma leitura de diretório pode reutilizar a mesma cópia
/// ordenada antes de reler o disco.
const SNAPSHOT_TTL: Duration = Duration::from_secs(15);
/// Número máximo de diretórios mantidos no cache de paginação. O limite baixo
/// evita guardar várias pastas gigantes na memória do servidor.
const SNAPSHOT_CACHE_MAX_DIRS: usize = 3;
/// Teto somado de entradas guardadas no cache; um diretório de 100 mil já
/// ocupa o orçamento inteiro.
const SNAPSHOT_CACHE_MAX_ENTRIES: usize = MAX_SCAN_ENTRIES;

/// Sinal de cancelamento de uma listagem. O handler de HTTP dispara quando o
/// cliente cai; a varredura confere a cada lote e devolve o worker.
#[derive(Debug, Clone, Default)]
pub struct ScanCancel(Arc<std::sync::atomic::AtomicBool>);

impl ScanCancel {
    pub fn cancel(&self) {
        self.0.store(true, std::sync::atomic::Ordering::SeqCst);
    }

    fn is_cancelled(&self) -> bool {
        self.0.load(std::sync::atomic::Ordering::SeqCst)
    }
}

/// Chave da cópia ordenada: raiz, diretório e a combinação de ordenação/filtro.
#[derive(Debug, Clone, PartialEq, Eq)]
struct SnapshotKey {
    root: String,
    canonical: PathBuf,
    sort: SortBy,
    order: SortOrder,
    extension: Option<String>,
}

/// Identidade física do diretório. Se ele for trocado, renomeado ou tiver uma
/// entrada adicionada/removida, mtime/ctime mudam e a cópia é descartada.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct DirSignature {
    dev: u64,
    ino: u64,
    mtime: i64,
    mtime_nsec: i64,
    ctime: i64,
    ctime_nsec: i64,
}

/// Entrada guardada sem os textos derivados; o `display_name` é montado só
/// para as entradas da página, mantendo o snapshot compacto.
#[derive(Debug, Clone)]
struct CachedEntry {
    name_bytes: Vec<u8>,
    kind: EntryKind,
    size: u64,
    modified_ms: Option<i64>,
}

impl CachedEntry {
    fn from_fs(entry: FsDirEntry) -> Result<Self, BrowseError> {
        let name_bytes = raw_name_bytes(&entry.file_name());
        let metadata = entry.metadata().map_err(map_io)?;

        Ok(Self {
            name_bytes,
            kind: entry_kind(&metadata),
            size: metadata.len(),
            modified_ms: modified_ms(&metadata),
        })
    }

    fn sort_key(&self) -> SortKey<'_> {
        SortKey {
            name: &self.name_bytes,
            size: self.size,
            modified_ms: self.modified_ms,
        }
    }

    fn to_entry(&self) -> Entry {
        let name = String::from_utf8_lossy(&self.name_bytes).into_owned();
        let valid_utf8 = std::str::from_utf8(&self.name_bytes).is_ok();
        let (display_name, unsafe_name) = display_name_for(&name, valid_utf8);

        Entry {
            hidden: name.starts_with('.'),
            name,
            display_name,
            unsafe_name,
            name_bytes: self.name_bytes.clone(),
            kind: self.kind,
            size: self.size,
            modified_ms: self.modified_ms,
        }
    }
}

struct CachedSnapshot {
    key: SnapshotKey,
    signature: DirSignature,
    entries: Arc<Vec<CachedEntry>>,
    created: Instant,
}

#[derive(Default)]
struct SnapshotCache {
    snapshots: Vec<CachedSnapshot>,
}

static SNAPSHOT_CACHE: OnceLock<Mutex<SnapshotCache>> = OnceLock::new();

#[cfg(test)]
static SNAPSHOT_READS: OnceLock<Mutex<HashMap<PathBuf, usize>>> = OnceLock::new();

fn snapshot_cache() -> &'static Mutex<SnapshotCache> {
    SNAPSHOT_CACHE.get_or_init(|| Mutex::new(SnapshotCache::default()))
}

fn directory_signature(file: &File) -> Result<DirSignature, BrowseError> {
    use std::os::unix::fs::MetadataExt;

    let metadata = file.metadata().map_err(map_io)?;
    Ok(DirSignature {
        dev: metadata.dev(),
        ino: metadata.ino(),
        mtime: metadata.mtime(),
        mtime_nsec: metadata.mtime_nsec(),
        ctime: metadata.ctime(),
        ctime_nsec: metadata.ctime_nsec(),
    })
}

fn cached_snapshot(key: &SnapshotKey, signature: DirSignature) -> Option<Arc<Vec<CachedEntry>>> {
    let mut cache = snapshot_cache()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let now = Instant::now();

    cache
        .snapshots
        .retain(|snapshot| now.duration_since(snapshot.created) < SNAPSHOT_TTL);

    let position = cache
        .snapshots
        .iter()
        .position(|snapshot| snapshot.key == *key && snapshot.signature == signature)?;
    let snapshot = cache.snapshots.remove(position);
    let entries = snapshot.entries.clone();
    cache.snapshots.push(snapshot);

    Some(entries)
}

fn store_snapshot(key: SnapshotKey, signature: DirSignature, entries: Arc<Vec<CachedEntry>>) {
    if entries.len() > SNAPSHOT_CACHE_MAX_ENTRIES {
        return;
    }

    let mut cache = snapshot_cache()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let now = Instant::now();

    cache.snapshots.retain(|snapshot| {
        now.duration_since(snapshot.created) < SNAPSHOT_TTL && snapshot.key != key
    });

    let mut total: usize = cache
        .snapshots
        .iter()
        .map(|snapshot| snapshot.entries.len())
        .sum();
    while !cache.snapshots.is_empty()
        && (cache.snapshots.len() >= SNAPSHOT_CACHE_MAX_DIRS
            || total + entries.len() > SNAPSHOT_CACHE_MAX_ENTRIES)
    {
        if let Some(removed) = cache.snapshots.first() {
            total = total.saturating_sub(removed.entries.len());
        }
        cache.snapshots.remove(0);
    }

    cache.snapshots.push(CachedSnapshot {
        key,
        signature,
        entries,
        created: now,
    });
}

#[cfg(test)]
fn record_snapshot_read(canonical: &Path) {
    let mut reads = SNAPSHOT_READS
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    *reads.entry(canonical.to_path_buf()).or_insert(0) += 1;
}

#[cfg(test)]
pub(crate) fn snapshot_reads_for_tests(canonical: &Path) -> usize {
    SNAPSHOT_READS
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .get(canonical)
        .copied()
        .unwrap_or(0)
}

/// Entrada recente com a raiz e o caminho relativo já montados.
#[derive(Debug, Clone, Serialize)]
pub struct RecentEntry {
    pub root: String,
    pub path: String,
    pub read_only: bool,
    pub entry: Entry,
}

/// Página de arquivos recentes, encontrados em até duas camadas de pastas.
#[derive(Debug, Clone, Serialize)]
pub struct RecentPage {
    pub items: Vec<RecentEntry>,
    pub next_cursor: Option<String>,
}

struct RecentDir {
    root: String,
    path: String,
    read_only: bool,
    modified_ms: i64,
}

fn join_relative(base: &str, name: &str) -> String {
    if base.is_empty() {
        name.to_string()
    } else {
        format!("{base}/{name}")
    }
}

fn decode_recent_cursor(raw: &str) -> Result<usize, BrowseError> {
    raw.strip_prefix("recent-1:")
        .and_then(|value| value.parse::<usize>().ok())
        .ok_or(BrowseError::InvalidCursor)
}

fn encode_recent_cursor(offset: usize) -> String {
    format!("recent-1:{offset}")
}

fn recent_page_options(path: &str, limit: usize) -> ListOptions {
    ListOptions {
        path: path.to_string(),
        cursor: None,
        limit,
        sort: SortBy::Modified,
        order: SortOrder::Desc,
        extension: None,
    }
}

/// Lista os arquivos modificados mais recentemente nas raízes, olhando o
/// primeiro nível e até duas camadas de pastas. O resultado é paginado e
/// devolve só os itens pedidos, sem levar a árvore inteira para o cliente.
pub fn recent_page(
    config: &Config,
    limit: usize,
    cursor: Option<&str>,
    cancel: &ScanCancel,
) -> Result<RecentPage, BrowseError> {
    if limit == 0 || limit > 100 {
        return Err(BrowseError::InvalidOptions);
    }
    let offset = match cursor {
        Some(raw) => decode_recent_cursor(raw)?,
        None => 0,
    };

    let mut files: Vec<RecentEntry> = Vec::new();
    let mut seen: HashSet<(String, String)> = HashSet::new();
    let mut first_dirs: Vec<RecentDir> = Vec::new();

    let mut push_file = |root: &str, path: String, read_only: bool, entry: Entry| {
        if entry.hidden || entry.kind != EntryKind::File {
            return;
        }
        if seen.insert((root.to_string(), path.clone())) {
            files.push(RecentEntry {
                root: root.to_string(),
                path,
                read_only,
                entry,
            });
        }
    };

    for root in &config.roots {
        if cancel.is_cancelled() {
            return Err(BrowseError::Cancelled);
        }
        let options = recent_page_options("", 40);
        let Ok(page) = list_directory_cancellable(config, &root.name, &options, cancel) else {
            continue;
        };
        let read_only = page.read_only || root.read_only;
        for entry in page.entries {
            if entry.hidden {
                continue;
            }
            match entry.kind {
                EntryKind::File => push_file(&root.name, entry.name.clone(), read_only, entry),
                EntryKind::Directory => first_dirs.push(RecentDir {
                    root: root.name.clone(),
                    path: entry.name.clone(),
                    read_only,
                    modified_ms: entry.modified_ms.unwrap_or(i64::MIN),
                }),
                _ => {}
            }
        }
    }

    first_dirs.sort_by(|left, right| {
        right
            .modified_ms
            .cmp(&left.modified_ms)
            .then_with(|| left.root.cmp(&right.root))
            .then_with(|| left.path.cmp(&right.path))
    });
    first_dirs.truncate(8);

    let mut second_dirs: Vec<RecentDir> = Vec::new();
    for dir in &first_dirs {
        if cancel.is_cancelled() {
            return Err(BrowseError::Cancelled);
        }
        let options = recent_page_options(&dir.path, 12);
        let Ok(page) = list_directory_cancellable(config, &dir.root, &options, cancel) else {
            continue;
        };
        for entry in page.entries {
            if entry.hidden {
                continue;
            }
            let path = join_relative(&dir.path, &entry.name);
            match entry.kind {
                EntryKind::File => push_file(&dir.root, path, dir.read_only, entry),
                EntryKind::Directory => second_dirs.push(RecentDir {
                    root: dir.root.clone(),
                    path,
                    read_only: dir.read_only,
                    modified_ms: entry.modified_ms.unwrap_or(i64::MIN),
                }),
                _ => {}
            }
        }
    }

    second_dirs.sort_by(|left, right| {
        right
            .modified_ms
            .cmp(&left.modified_ms)
            .then_with(|| left.root.cmp(&right.root))
            .then_with(|| left.path.cmp(&right.path))
    });
    second_dirs.truncate(2);
    for dir in &second_dirs {
        if cancel.is_cancelled() {
            return Err(BrowseError::Cancelled);
        }
        let options = recent_page_options(&dir.path, 8);
        let Ok(page) = list_directory_cancellable(config, &dir.root, &options, cancel) else {
            continue;
        };
        for entry in page.entries {
            if entry.hidden {
                continue;
            }
            if entry.kind == EntryKind::File {
                let path = join_relative(&dir.path, &entry.name);
                push_file(&dir.root, path, dir.read_only, entry);
            }
        }
    }

    files.sort_by(|left, right| {
        right
            .entry
            .modified_ms
            .unwrap_or(i64::MIN)
            .cmp(&left.entry.modified_ms.unwrap_or(i64::MIN))
            .then_with(|| left.root.cmp(&right.root))
            .then_with(|| left.path.cmp(&right.path))
    });

    let total = files.len();
    let start = offset.min(total);
    let end = start.saturating_add(limit).min(total);
    let items: Vec<RecentEntry> = files.drain(start..end).collect();
    let next_cursor = if end < total {
        Some(encode_recent_cursor(end))
    } else {
        None
    };

    Ok(RecentPage { items, next_cursor })
}

/// Lê e ordena o diretório uma vez. Falha de tempo/teto não deixa cópia
/// parcial no cache.
fn read_snapshot(
    handle: &DirectoryHandle,
    suffix: &Option<String>,
    sort: SortBy,
    order: SortOrder,
    limits: ScanLimits,
    cancel: &ScanCancel,
    started: Instant,
) -> Result<Vec<CachedEntry>, BrowseError> {
    let entries_iter = handle.read()?;
    let mut visited = 0usize;
    let mut matched = 0usize;
    let mut entries = Vec::new();

    for item in entries_iter {
        visited += 1;

        if visited.is_multiple_of(64)
            && (cancel.is_cancelled() || started.elapsed() > limits.time_limit)
        {
            return Err(if cancel.is_cancelled() {
                BrowseError::Cancelled
            } else {
                BrowseError::TimeLimit
            });
        }

        let item = item.map_err(map_io)?;
        if item
            .file_name()
            .to_string_lossy()
            .starts_with(crate::operations::RESERVED_UPLOAD_PREFIX)
        {
            continue;
        }
        let entry = CachedEntry::from_fs(item)?;

        // O filtro roda antes do teto: uma pasta com muitos arquivos de outra
        // extensão não deve esgotar o limite de quem pediu só uma extensão.
        if let Some(suffix) = suffix
            && entry.kind != EntryKind::Directory
            && !String::from_utf8_lossy(&entry.name_bytes)
                .to_ascii_lowercase()
                .ends_with(suffix.as_str())
        {
            continue;
        }

        if matched >= limits.max_entries {
            return Err(BrowseError::TooManyEntries);
        }
        matched += 1;
        entries.push(entry);
    }

    if cancel.is_cancelled() {
        return Err(BrowseError::Cancelled);
    }
    if started.elapsed() > limits.time_limit {
        return Err(BrowseError::TimeLimit);
    }

    entries.sort_by(|left, right| compare_keys(left.sort_key(), right.sort_key(), sort, order));

    Ok(entries)
}

/// Lista uma página de diretório com os limites padrão.
pub fn list_directory(
    config: &Config,
    root_name: &str,
    options: &ListOptions,
) -> Result<DirectoryPage, BrowseError> {
    list_directory_with_limits(
        config,
        root_name,
        options,
        ScanLimits::default(),
        &ScanCancel::default(),
    )
}

/// Lista uma página que pode ser interrompida se o cliente desconectar.
pub fn list_directory_cancellable(
    config: &Config,
    root_name: &str,
    options: &ListOptions,
    cancel: &ScanCancel,
) -> Result<DirectoryPage, BrowseError> {
    list_directory_with_limits(config, root_name, options, ScanLimits::default(), cancel)
}

fn list_directory_with_limits(
    config: &Config,
    root_name: &str,
    options: &ListOptions,
    limits: ScanLimits,
    cancel: &ScanCancel,
) -> Result<DirectoryPage, BrowseError> {
    if options.limit == 0 || options.limit > MAX_PAGE_SIZE {
        return Err(BrowseError::InvalidOptions);
    }

    #[cfg(test)]
    {
        let delay = TEST_SCAN_DELAY_MS.load(std::sync::atomic::Ordering::Relaxed);
        let deadline = Instant::now() + Duration::from_millis(delay);
        while delay > 0 && Instant::now() < deadline {
            if cancel.is_cancelled() {
                return Err(BrowseError::Cancelled);
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            std::thread::sleep(remaining.min(Duration::from_millis(10)));
        }
    }

    let extension = normalize_extension(options.extension.as_deref())?;
    let suffix = extension.as_ref().map(|value| format!(".{value}"));
    let cursor = options
        .cursor
        .as_deref()
        .map(|raw| decode_cursor(raw, options.sort, options.order))
        .transpose()?;

    let resolved = resolve_directory(config, root_name, &options.path)?;
    let handle = open_directory_handle(&resolved.root_path, &resolved.canonical)?;
    let signature = directory_signature(handle.file())?;
    let started = Instant::now();
    let key = SnapshotKey {
        root: resolved.root_name.clone(),
        canonical: resolved.canonical.clone(),
        sort: options.sort,
        order: options.order,
        extension: extension.clone(),
    };

    let snapshot = match cached_snapshot(&key, signature) {
        Some(entries) => entries,
        None => {
            #[cfg(test)]
            record_snapshot_read(&resolved.canonical);

            let entries = Arc::new(read_snapshot(
                &handle,
                &suffix,
                options.sort,
                options.order,
                limits,
                cancel,
                started,
            )?);
            if limits == ScanLimits::default() {
                store_snapshot(key, signature, entries.clone());
            }
            entries
        }
    };

    let start = match &cursor {
        Some(cursor) => snapshot.partition_point(|entry| {
            compare_keys(
                entry.sort_key(),
                SortKey::from_cursor(cursor),
                options.sort,
                options.order,
            ) != Ordering::Greater
        }),
        None => 0,
    };
    let end = start.saturating_add(options.limit).min(snapshot.len());
    let has_more = end < snapshot.len();
    let entries: Vec<Entry> = snapshot[start..end]
        .iter()
        .map(CachedEntry::to_entry)
        .collect();

    let next_cursor = if has_more {
        entries
            .last()
            .map(|entry| encode_cursor(entry, options.sort, options.order))
    } else {
        None
    };

    Ok(DirectoryPage {
        root: resolved.root_name,
        read_only: resolved.read_only,
        path: resolved.relative,
        sort: options.sort,
        order: options.order,
        entries,
        next_cursor,
    })
}

/// Lê o caminho relativo sem componente `.`, `..`, raiz ou prefixo.
fn clean_relative(raw: &str) -> Result<PathBuf, BrowseError> {
    if raw.is_empty() {
        return Ok(PathBuf::new());
    }

    if raw.len() > MAX_PATH_BYTES || raw.contains('\0') || raw.starts_with('/') {
        return Err(BrowseError::InvalidPath);
    }

    if raw
        .split('/')
        .any(|part| part.is_empty() || part == "." || part == "..")
    {
        return Err(BrowseError::InvalidPath);
    }
    if raw
        .split('/')
        .any(|part| part.starts_with(crate::operations::RESERVED_UPLOAD_PREFIX))
    {
        return Err(BrowseError::NotFound);
    }

    let mut clean = PathBuf::new();
    for component in Path::new(raw).components() {
        match component {
            Component::Normal(name) => clean.push(name),
            Component::CurDir
            | Component::ParentDir
            | Component::RootDir
            | Component::Prefix(_) => return Err(BrowseError::InvalidPath),
        }
    }

    if clean.as_os_str().is_empty() {
        return Err(BrowseError::InvalidPath);
    }

    Ok(clean)
}

pub(crate) fn display_relative(path: &Path) -> String {
    path.components()
        .map(|component| component.as_os_str().to_string_lossy())
        .collect::<Vec<_>>()
        .join("/")
}

/// Caminha pelos componentes seguindo symlinks apenas no sentido lexical.
///
/// Serve para decidir se um caminho que falhou com `EACCES` na canonicalização
/// aponta para fora da raiz. Não abre o alvo; nomes e links são lidos com
/// `symlink_metadata`/`read_link`, que não exigem permissão dentro do alvo.
fn escapes_root_lexically(root: &Path, relative: &Path) -> bool {
    let mut pending = components_after_root(relative);
    let mut current = root.to_path_buf();
    let mut followed = 0usize;

    while let Some(component) = pending.pop_front() {
        current.push(component);

        let Ok(metadata) = fs::symlink_metadata(&current) else {
            return false;
        };

        if !metadata.file_type().is_symlink() {
            continue;
        }

        followed += 1;
        if followed > 40 {
            return true;
        }

        let Ok(target) = fs::read_link(&current) else {
            return false;
        };
        let mut resolved = if target.is_absolute() {
            target
        } else {
            current.parent().unwrap_or(root).to_path_buf().join(target)
        };
        resolved = normalize_lexical(&resolved);

        if !resolved.starts_with(root) {
            return true;
        }

        // Reinicia a caminhada pelo alvo para seguir também symlinks que
        // aparecem dentro dele, sem perder os componentes restantes.
        let Ok(rest) = resolved.strip_prefix(root) else {
            return true;
        };
        let mut restart = components_after_root(rest);
        restart.extend(pending);
        pending = restart;
        current = root.to_path_buf();
    }

    false
}

fn components_after_root(path: &Path) -> std::collections::VecDeque<std::ffi::OsString> {
    path.components()
        .filter_map(|component| match component {
            Component::Normal(name) => Some(name.to_os_string()),
            _ => None,
        })
        .collect()
}

fn normalize_lexical(path: &Path) -> PathBuf {
    let mut normalized = PathBuf::new();

    for component in path.components() {
        match component {
            Component::ParentDir => {
                normalized.pop();
            }
            Component::CurDir => {}
            other => normalized.push(other.as_os_str()),
        }
    }

    normalized
}

pub(crate) fn find_root<'a>(config: &'a Config, name: &str) -> Result<&'a RootConfig, BrowseError> {
    config
        .roots
        .iter()
        .find(|root| root.name == name)
        .ok_or(BrowseError::NotFound)
}

fn normalize_extension(raw: Option<&str>) -> Result<Option<String>, BrowseError> {
    let Some(raw) = raw else {
        return Ok(None);
    };

    let value = raw.trim().trim_start_matches('.').to_ascii_lowercase();
    if value.is_empty() {
        return Ok(None);
    }

    if value.contains(['/', '\\', '\0']) {
        return Err(BrowseError::InvalidOptions);
    }

    Ok(Some(value))
}

/// Escapa controles e caracteres bidirecionais para a interface não ser
/// enganada por nomes como `arquivo<U+202E>txt.exe`.
///
/// O nome é exibido em NFC. Quando o nome bruto não é NFC (por exemplo `e` +
/// acento combinante) ou não é UTF-8 válido, `unsafe_name` marca a diferença
/// para dois arquivos visualmente iguais não passarem um pelo outro.
pub(crate) fn display_name_for(name: &str, valid_utf8: bool) -> (String, bool) {
    use unicode_normalization::UnicodeNormalization;

    let normalized = name.nfc().collect::<String>();
    let display = escape_display_text(&normalized);
    let suspicious = !valid_utf8 || normalized != name || display != normalized;
    (display, suspicious)
}

/// Texto de busca: binário devolve `None`; UTF-16 é decodificado; o resto usa
/// UTF-8 com replacement, como a leitura de texto da issue #4.
pub(crate) fn decode_search_text(sample: &[u8], bytes: &[u8]) -> Option<String> {
    match classify_sample(sample) {
        SampleEncoding::Binary => None,
        SampleEncoding::Utf16Le | SampleEncoding::Utf16Be => {
            Some(decode_utf16(bytes, classify_sample(sample)).0)
        }
        _ => Some(String::from_utf8_lossy(bytes).into_owned()),
    }
}

/// Escapa o trecho devolvido pela busca antes de ele chegar à interface.
pub(crate) fn escape_display_text(value: &str) -> String {
    let mut display = String::with_capacity(value.len());
    for character in value.chars() {
        if is_suspicious_character(character) {
            use std::fmt::Write as _;
            let _ = write!(display, "\\u{{{:04x}}}", character as u32);
        } else {
            display.push(character);
        }
    }
    display
}

fn is_suspicious_character(character: char) -> bool {
    character.is_control()
        || matches!(
            character as u32,
            0x061C | 0x200B | 0x200E | 0x200F | 0x202A..=0x202E | 0x2060 | 0x2066..=0x2069
                | 0xFEFF
        )
}

/// Nome do arquivo em bytes, sem depender de UTF-8 válido.
fn raw_name_bytes(name: &std::ffi::OsStr) -> Vec<u8> {
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStrExt;

        name.as_bytes().to_vec()
    }

    #[cfg(not(unix))]
    {
        name.to_string_lossy().into_owned().into_bytes()
    }
}

pub(crate) fn entry_kind(metadata: &Metadata) -> EntryKind {
    let file_type = metadata.file_type();

    if file_type.is_symlink() {
        EntryKind::Symlink
    } else if file_type.is_dir() {
        EntryKind::Directory
    } else if file_type.is_file() {
        EntryKind::File
    } else {
        EntryKind::Other
    }
}

pub(crate) fn modified_ms(metadata: &Metadata) -> Option<i64> {
    let modified = metadata.modified().ok()?;

    match modified.duration_since(UNIX_EPOCH) {
        Ok(duration) => i64::try_from(duration.as_millis()).ok(),
        Err(error) => i64::try_from(error.duration().as_millis())
            .ok()
            .map(|value| -value),
    }
}

/// Garante, na subida, que a plataforma permite confirmar o descritor aberto.
///
/// No Linux, `/proc/self/fd/N` é a única forma de saber o caminho real que o
/// descritor abriu. Sem `/proc`, a checagem pós-abertura não existe e o produto
/// não deve subir fingindo que a garantia está ativa.
#[cfg(target_os = "linux")]
pub fn ensure_secure_open_support() -> anyhow::Result<()> {
    ensure_proc_fd(Path::new("/proc/self/fd"))
}

#[cfg(not(target_os = "linux"))]
pub fn ensure_secure_open_support() -> anyhow::Result<()> {
    anyhow::bail!(
        "esta versão exige Linux com /proc montado; sem /proc/self/fd não é possível confirmar que o diretório aberto continua dentro da raiz"
    )
}

#[cfg(target_os = "linux")]
fn ensure_proc_fd(path: &Path) -> anyhow::Result<()> {
    let metadata = std::fs::metadata(path).map_err(|_| {
        anyhow::anyhow!(
            "o Cais exige Linux com /proc montado: /proc/self/fd não está disponível para confirmar descritores de diretório"
        )
    })?;

    if !metadata.is_dir() {
        anyhow::bail!(
            "o Cais exige /proc/self/fd como diretório para confirmar descritores de diretório"
        );
    }

    Ok(())
}

/// Diretório aberto e confirmado, mantido vivo para leituras relativas.
///
/// `ReadDir` do sistema abre o próprio descritor, mas `entry.path()` aponta
/// para `/proc/self/fd/<fd do File>`; se o `File` original for fechado, esse
/// caminho deixa de existir. Guardar o descritor permite copiar e mover a
/// árvore sem reconstruir caminhos depois de fechar o fd.
pub struct DirectoryHandle {
    file: File,
}

impl DirectoryHandle {
    /// Caminho mágico `/proc/self/fd/N` do descritor ainda aberto.
    pub fn proc_path(&self) -> PathBuf {
        Path::new("/proc/self/fd").join(std::os::fd::AsRawFd::as_raw_fd(&self.file).to_string())
    }

    /// Descritor aberto, para operações relativas e cópia de atributos.
    pub fn file(&self) -> &File {
        &self.file
    }

    /// Lista as entradas relativas ao descritor confirmado.
    pub fn read(&self) -> Result<ReadDir, BrowseError> {
        fs::read_dir(self.proc_path()).map_err(map_io)
    }
}

/// Abre um diretório sem seguir symlink no último componente.
pub fn open_directory_nofollow(path: &Path) -> Result<File, BrowseError> {
    #[cfg(target_os = "linux")]
    {
        fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC)
            .open(path)
            .map_err(map_io)
    }

    #[cfg(not(target_os = "linux"))]
    {
        let _ = path;
        Err(BrowseError::UnsupportedPlatform)
    }
}

/// Caminho real do descritor em `/proc/self/fd`, sem seguir outro caminho.
pub(crate) fn opened_descriptor_path(file: &File) -> io::Result<PathBuf> {
    #[cfg(target_os = "linux")]
    {
        use std::os::fd::AsRawFd;

        fs::read_link(Path::new("/proc/self/fd").join(file.as_raw_fd().to_string()))
    }

    #[cfg(not(target_os = "linux"))]
    {
        let _ = file;
        Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "/proc/self/fd exige Linux",
        ))
    }
}

/// Abre o diretório por um descritor e confirma o caminho real.
///
/// No Linux, `/proc/self/fd/N` devolve o caminho que o descritor realmente
/// abriu. Se um symlink for trocado entre a canonicalização e a abertura, o
/// alvo de fora aparece aqui e a operação é recusada.
pub fn open_directory_handle(
    root: &Path,
    canonical: &Path,
) -> Result<DirectoryHandle, BrowseError> {
    #[cfg(target_os = "linux")]
    {
        use std::os::fd::AsRawFd;

        let file = File::open(canonical).map_err(map_io)?;

        if !file.metadata().map_err(map_io)?.is_dir() {
            return Err(BrowseError::NotDirectory);
        }

        let proc_fd = Path::new("/proc/self/fd");
        if !proc_fd.is_dir() {
            tracing::error!(
                "/proc/self/fd indisponível; não é possível confirmar o diretório aberto"
            );
            return Err(BrowseError::UnsupportedPlatform);
        }

        let fd_path = proc_fd.join(file.as_raw_fd().to_string());
        let opened = fs::read_link(&fd_path).map_err(map_io)?;

        if !opened.starts_with(root) {
            return Err(BrowseError::NotFound);
        }

        Ok(DirectoryHandle { file })
    }

    #[cfg(not(target_os = "linux"))]
    {
        let _ = (root, canonical);
        tracing::error!(
            "abertura segura de diretório exige Linux com /proc; plataforma não suportada"
        );
        Err(BrowseError::UnsupportedPlatform)
    }
}

/// Lista um diretório por descritor confirmado.
pub fn open_directory(root: &Path, canonical: &Path) -> Result<ReadDir, BrowseError> {
    open_directory_handle(root, canonical)?.read()
}

/// Abre um arquivo e confirma pelo descritor que ele segue dentro da raiz.
pub fn open_file(root: &Path, canonical: &Path) -> Result<File, BrowseError> {
    #[cfg(target_os = "linux")]
    {
        let file = File::open(canonical).map_err(map_io)?;

        if !file.metadata().map_err(map_io)?.is_file() {
            return Err(BrowseError::NotFile);
        }

        verify_file_descriptor(root, &file)?;
        Ok(file)
    }

    #[cfg(not(target_os = "linux"))]
    {
        let _ = (root, canonical);
        tracing::error!("abertura segura de arquivo exige Linux com /proc");
        Err(BrowseError::UnsupportedPlatform)
    }
}

/// Abre um arquivo para leitura sem bloquear em FIFO e sem seguir symlink.
///
/// A busca usa esta variante porque `File::open` num FIFO sem escritor fica
/// parado. `O_NONBLOCK` faz a abertura voltar e o `fstat` abaixo recusa
/// qualquer coisa que não seja arquivo regular.
pub fn open_file_nonblock(root: &Path, canonical: &Path) -> Result<File, BrowseError> {
    #[cfg(target_os = "linux")]
    {
        use std::os::unix::fs::OpenOptionsExt;

        let file = fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW)
            .open(canonical)
            .map_err(map_io)?;

        if !file.metadata().map_err(map_io)?.is_file() {
            return Err(BrowseError::NotFile);
        }

        verify_file_descriptor(root, &file)?;
        Ok(file)
    }

    #[cfg(not(target_os = "linux"))]
    {
        let _ = (root, canonical);
        tracing::error!("abertura segura de arquivo exige Linux com /proc");
        Err(BrowseError::UnsupportedPlatform)
    }
}

/// Confere pelo `/proc/self/fd` que o descritor aberto está dentro da raiz.
#[cfg(target_os = "linux")]
pub(crate) fn verify_file_descriptor(root: &Path, file: &File) -> Result<(), BrowseError> {
    use std::os::fd::AsRawFd;

    let proc_fd = Path::new("/proc/self/fd");
    if !proc_fd.is_dir() {
        tracing::error!("/proc/self/fd indisponível; não é possível confirmar o arquivo aberto");
        return Err(BrowseError::UnsupportedPlatform);
    }

    let fd_path = proc_fd.join(file.as_raw_fd().to_string());
    let opened = fs::read_link(&fd_path).map_err(map_io)?;

    if !opened.starts_with(root) {
        return Err(BrowseError::NotFound);
    }

    Ok(())
}

fn map_io(error: io::Error) -> BrowseError {
    match error.kind() {
        io::ErrorKind::PermissionDenied => BrowseError::PermissionDenied,
        io::ErrorKind::NotFound => BrowseError::NotFound,
        _ => BrowseError::NotFound,
    }
}

#[derive(Debug, Clone, Copy)]
struct SortKey<'a> {
    name: &'a [u8],
    size: u64,
    modified_ms: Option<i64>,
}

impl<'a> SortKey<'a> {
    fn from_cursor(cursor: &'a Cursor) -> Self {
        Self {
            name: &cursor.name,
            size: cursor.size,
            modified_ms: cursor.modified_ms,
        }
    }
}

fn compare_keys(left: SortKey<'_>, right: SortKey<'_>, sort: SortBy, order: SortOrder) -> Ordering {
    let primary = match sort {
        SortBy::Name => left.name.cmp(right.name),
        SortBy::Size => left.size.cmp(&right.size),
        SortBy::Modified => left.modified_ms.cmp(&right.modified_ms),
    };
    let primary = if order == SortOrder::Desc {
        primary.reverse()
    } else {
        primary
    };

    primary.then_with(|| left.name.cmp(right.name))
}

fn encode_cursor(entry: &Entry, sort: SortBy, order: SortOrder) -> String {
    let cursor = CursorWire {
        version: CURSOR_VERSION,
        sort,
        order,
        name_hex: hex_encode(&entry.name_bytes),
        size: entry.size,
        modified_ms: entry.modified_ms,
    };
    let bytes = serde_json::to_vec(&cursor).expect("cursor serializável");
    hex_encode(&bytes)
}

fn decode_cursor(raw: &str, sort: SortBy, order: SortOrder) -> Result<Cursor, BrowseError> {
    let bytes = hex_decode(raw).ok_or(BrowseError::InvalidCursor)?;
    let cursor: CursorWire =
        serde_json::from_slice(&bytes).map_err(|_| BrowseError::InvalidCursor)?;

    if cursor.version != CURSOR_VERSION || cursor.sort != sort || cursor.order != order {
        return Err(BrowseError::InvalidCursor);
    }

    let name = hex_decode(&cursor.name_hex).ok_or(BrowseError::InvalidCursor)?;

    Ok(Cursor {
        name,
        size: cursor.size,
        modified_ms: cursor.modified_ms,
    })
}

fn hex_encode(bytes: &[u8]) -> String {
    let mut output = String::with_capacity(bytes.len() * 2);

    for byte in bytes {
        let _ = write!(output, "{byte:02x}");
    }

    output
}

fn hex_decode(raw: &str) -> Option<Vec<u8>> {
    if !raw.len().is_multiple_of(2) {
        return None;
    }

    raw.as_bytes()
        .chunks(2)
        .map(|pair| Some((hex_value(pair[0])? << 4) | hex_value(pair[1])?))
        .collect()
}

fn hex_value(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        ffi::OsString,
        os::unix::{
            ffi::OsStringExt,
            fs::{PermissionsExt, symlink},
        },
    };
    use tempfile::tempdir;

    #[test]
    fn security_attributes_are_never_preserved() {
        assert!(!is_preservable_xattr(b"security.capability"));
        assert!(!is_preservable_xattr(b"security.selinux"));
        assert!(is_preservable_xattr(b"system.posix_acl_access"));
        assert!(is_preservable_xattr(b"user.cais"));
    }

    fn config(root: &Path, read_only: bool) -> Config {
        Config {
            roots: vec![RootConfig {
                name: "dados".to_string(),
                path: fs::canonicalize(root).expect("raiz canônica"),
                read_only,
            }],
            ..Config::default()
        }
    }

    fn options(path: &str) -> ListOptions {
        ListOptions {
            path: path.to_string(),
            cursor: None,
            limit: DEFAULT_PAGE_SIZE,
            sort: SortBy::Name,
            order: SortOrder::Asc,
            extension: None,
        }
    }

    #[test]
    fn rejects_lexical_escapes() {
        for raw in ["..", "../fora", "a/../b", "/etc", "a/./b", "a//b", "a/"] {
            assert_eq!(
                clean_relative(raw),
                Err(BrowseError::InvalidPath),
                "{raw} deveria ser recusado"
            );
        }

        assert_eq!(clean_relative("").expect("raiz"), PathBuf::new());
        assert_eq!(
            clean_relative("a/b").expect("relativo"),
            PathBuf::from("a/b")
        );
    }

    #[test]
    fn internal_symlink_is_allowed_and_external_is_refused() {
        let root = tempdir().expect("raiz");
        let outside = tempdir().expect("fora");
        fs::create_dir(root.path().join("dentro")).expect("dir interno");
        symlink(root.path().join("dentro"), root.path().join("link")).expect("symlink interno");
        symlink(outside.path(), root.path().join("fuga")).expect("symlink externo");

        let config = config(root.path(), false);
        let internal = resolve_directory(&config, "dados", "link").expect("link interno");
        assert_eq!(
            internal.canonical,
            fs::canonicalize(root.path().join("dentro")).expect("alvo")
        );

        assert!(matches!(
            resolve_directory(&config, "dados", "fuga"),
            Err(BrowseError::NotFound)
        ));
    }

    #[test]
    fn missing_and_removed_roots_are_uniform_not_found() {
        let root = tempdir().expect("raiz");
        let config = config(root.path(), false);

        assert!(matches!(
            resolve_directory(&config, "dados", "nao-existe"),
            Err(BrowseError::NotFound)
        ));
        assert!(matches!(
            resolve_directory(&config, "outra", ""),
            Err(BrowseError::NotFound)
        ));

        fs::remove_dir_all(root.path()).expect("remove raiz");
        assert!(matches!(
            resolve_directory(&config, "dados", ""),
            Err(BrowseError::NotFound)
        ));
    }

    #[test]
    fn permission_denied_is_reported() {
        let root = tempdir().expect("raiz");
        let denied = root.path().join("fechado");
        fs::create_dir(&denied).expect("dir negado");
        fs::set_permissions(&denied, fs::Permissions::from_mode(0o000)).expect("chmod");

        let config = config(root.path(), false);
        let result = list_directory(&config, "dados", &options("fechado"));

        fs::set_permissions(&denied, fs::Permissions::from_mode(0o700)).expect("restaura chmod");
        assert!(matches!(result, Err(BrowseError::PermissionDenied)));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn startup_requires_proc_fd_and_fails_with_a_clear_message() {
        let dir = tempdir().expect("diretório temporário");
        ensure_proc_fd(dir.path()).expect("diretório comum");

        let error = ensure_proc_fd(&dir.path().join("nao-existe"))
            .expect_err("sem /proc/self/fd a subida precisa falhar");
        assert!(
            error.to_string().contains("/proc/self/fd"),
            "mensagem precisa explicar a dependência de /proc: {error}"
        );
    }

    #[test]
    fn outside_directory_is_refused_after_the_descriptor_opens() {
        let root = tempdir().expect("raiz");
        let outside = tempdir().expect("fora");

        assert!(
            matches!(
                open_directory(root.path(), outside.path()),
                Err(BrowseError::NotFound)
            ),
            "a checagem do descritor precisa barrar um alvo fora da raiz"
        );
    }

    #[test]
    fn lists_metadata_sorts_filters_and_marks_hidden() {
        let root = tempdir().expect("raiz");
        fs::write(root.path().join("b.txt"), b"dois").expect("b");
        fs::write(root.path().join("a.rs"), b"um").expect("a");
        fs::write(root.path().join(".oculto"), b"x").expect("oculto");
        fs::create_dir(root.path().join("pasta")).expect("pasta");

        let config = config(root.path(), true);
        let page = list_directory(&config, "dados", &options("")).expect("listagem");
        let names: Vec<&str> = page
            .entries
            .iter()
            .map(|entry| entry.name.as_str())
            .collect();

        assert_eq!(names, [".oculto", "a.rs", "b.txt", "pasta"]);
        assert!(page.read_only);
        assert_eq!(page.entries[0].kind, EntryKind::File);
        assert!(page.entries[0].hidden);
        assert_eq!(page.entries[3].kind, EntryKind::Directory);
        assert!(page.entries[1].modified_ms.is_some());

        let mut by_size = options("");
        by_size.sort = SortBy::Size;
        by_size.order = SortOrder::Desc;
        let page = list_directory(&config, "dados", &by_size).expect("por tamanho");
        assert_eq!(page.entries[0].name, "pasta");

        let mut only_rs = options("");
        only_rs.extension = Some("rs".to_string());
        let page = list_directory(&config, "dados", &only_rs).expect("por extensão");
        let names: Vec<&str> = page
            .entries
            .iter()
            .map(|entry| entry.name.as_str())
            .collect();
        assert_eq!(names, ["a.rs", "pasta"]);
    }

    #[test]
    fn cursor_survives_changes_in_the_directory() {
        let root = tempdir().expect("raiz");
        for name in ["a.txt", "b.txt", "c.txt", "d.txt"] {
            fs::write(root.path().join(name), name.as_bytes()).expect("arquivo");
        }

        let config = config(root.path(), false);
        let mut first = options("");
        first.limit = 2;
        let page = list_directory(&config, "dados", &first).expect("primeira página");
        let names: Vec<&str> = page
            .entries
            .iter()
            .map(|entry| entry.name.as_str())
            .collect();
        assert_eq!(names, ["a.txt", "b.txt"]);
        let cursor = page.next_cursor.expect("cursor");

        fs::remove_file(root.path().join("b.txt")).expect("remove o último item");

        let mut second = options("");
        second.limit = 2;
        second.cursor = Some(cursor);
        let page = list_directory(&config, "dados", &second).expect("segunda página");
        let names: Vec<&str> = page
            .entries
            .iter()
            .map(|entry| entry.name.as_str())
            .collect();
        assert_eq!(names, ["c.txt", "d.txt"]);
        assert!(page.next_cursor.is_none());
    }

    #[test]
    fn snapshot_serves_pages_without_rereading_the_directory() {
        let root = tempdir().expect("raiz");
        let names: Vec<String> = (0..12).map(|index| format!("arq-{index:02}.txt")).collect();
        for name in &names {
            fs::write(root.path().join(name), b"x").expect("arquivo");
        }

        let config = config(root.path(), false);
        let canonical = fs::canonicalize(root.path()).expect("raiz canônica");
        let mut options = options("");
        options.limit = 3;
        let mut seen = Vec::new();

        loop {
            let page = list_directory(&config, "dados", &options).expect("página");
            seen.extend(page.entries.iter().map(|entry| entry.name.clone()));
            match page.next_cursor {
                Some(cursor) => options.cursor = Some(cursor),
                None => break,
            }
        }

        assert_eq!(seen, names);
        assert_eq!(
            snapshot_reads_for_tests(&canonical),
            1,
            "as páginas seguintes devem reutilizar a cópia ordenada"
        );
    }

    #[test]
    fn snapshot_is_invalidated_when_the_directory_changes() {
        let root = tempdir().expect("raiz");
        for name in ["a.txt", "b.txt", "c.txt"] {
            fs::write(root.path().join(name), b"x").expect("arquivo");
        }

        let config = config(root.path(), false);
        let canonical = fs::canonicalize(root.path()).expect("raiz canônica");
        let mut options = options("");
        options.limit = 2;

        let first = list_directory(&config, "dados", &options).expect("primeira página");
        let first_names: Vec<&str> = first
            .entries
            .iter()
            .map(|entry| entry.name.as_str())
            .collect();
        assert_eq!(first_names, ["a.txt", "b.txt"]);

        fs::write(root.path().join("e.txt"), b"x").expect("arquivo novo");

        options.cursor = first.next_cursor;
        let second = list_directory(&config, "dados", &options).expect("segunda página");
        let second_names: Vec<&str> = second
            .entries
            .iter()
            .map(|entry| entry.name.as_str())
            .collect();
        assert_eq!(second_names, ["c.txt", "e.txt"]);
        assert_eq!(
            snapshot_reads_for_tests(&canonical),
            2,
            "mudança na pasta precisa descartar a cópia ordenada"
        );
    }

    #[test]
    fn snapshot_pages_entries_with_equal_sort_keys() {
        let root = tempdir().expect("raiz");
        for (name, size) in [("a.bin", 1), ("b.bin", 1), ("c.bin", 2), ("d.bin", 1)] {
            fs::write(root.path().join(name), vec![b'x'; size]).expect("arquivo");
        }

        let config = config(root.path(), false);
        let mut options = options("");
        options.limit = 2;
        options.sort = SortBy::Size;
        options.order = SortOrder::Asc;

        let first = list_directory(&config, "dados", &options).expect("primeira página");
        let first_names: Vec<&str> = first
            .entries
            .iter()
            .map(|entry| entry.name.as_str())
            .collect();
        assert_eq!(first_names, ["a.bin", "b.bin"]);

        options.cursor = first.next_cursor;
        let second = list_directory(&config, "dados", &options).expect("segunda página");
        let second_names: Vec<&str> = second
            .entries
            .iter()
            .map(|entry| entry.name.as_str())
            .collect();
        assert_eq!(second_names, ["d.bin", "c.bin"]);
        assert!(second.next_cursor.is_none());
    }

    #[test]
    fn cancelled_scan_stops_with_a_clear_error() {
        let root = tempdir().expect("raiz");
        for index in 0..300 {
            fs::write(root.path().join(format!("arq-{index:03}.txt")), b"x").expect("arquivo");
        }

        let config = config(root.path(), false);
        let cancel = ScanCancel::default();
        cancel.cancel();
        let result = list_directory_cancellable(&config, "dados", &options(""), &cancel);
        assert!(matches!(result, Err(BrowseError::Cancelled)));
    }

    #[test]
    fn scan_limits_are_clear() {
        let root = tempdir().expect("raiz");
        for name in ["a", "b", "c"] {
            fs::write(root.path().join(name), b"x").expect("arquivo");
        }

        let config = config(root.path(), false);
        let entries = list_directory_with_limits(
            &config,
            "dados",
            &options(""),
            ScanLimits {
                max_entries: 2,
                time_limit: SCAN_TIME_LIMIT,
            },
            &ScanCancel::default(),
        );
        assert!(matches!(entries, Err(BrowseError::TooManyEntries)));

        let timeout = list_directory_with_limits(
            &config,
            "dados",
            &options(""),
            ScanLimits {
                max_entries: 100,
                time_limit: Duration::ZERO,
            },
            &ScanCancel::default(),
        );
        assert!(matches!(timeout, Err(BrowseError::TimeLimit)));
    }

    #[test]
    fn extension_filter_counts_only_matching_entries_towards_the_cap() {
        let root = tempdir().expect("raiz");
        for name in ["a.txt", "b.txt", "c.txt", "d.txt", "e.txt"] {
            fs::write(root.path().join(name), b"x").expect("arquivo");
        }
        for name in ["a.rs", "b.rs"] {
            fs::write(root.path().join(name), b"x").expect("arquivo");
        }

        let config = config(root.path(), false);
        let mut only_rs = options("");
        only_rs.extension = Some("rs".to_string());
        let page = list_directory_with_limits(
            &config,
            "dados",
            &only_rs,
            ScanLimits {
                max_entries: 2,
                time_limit: SCAN_TIME_LIMIT,
            },
            &ScanCancel::default(),
        )
        .expect("o filtro roda antes do teto");
        let names: Vec<&str> = page
            .entries
            .iter()
            .map(|entry| entry.name.as_str())
            .collect();
        assert_eq!(names, ["a.rs", "b.rs"]);
    }

    #[test]
    fn cursor_keeps_non_utf8_names_visible_and_ordered() {
        let root = tempdir().expect("raiz");
        let first = OsString::from_vec(vec![b'a', 0xfe]);
        let second = OsString::from_vec(vec![b'a', 0xff]);
        fs::write(root.path().join(&first), b"1").expect("primeiro");
        fs::write(root.path().join(&second), b"2").expect("segundo");

        let config = config(root.path(), false);
        let mut page_options = options("");
        page_options.limit = 1;
        let page = list_directory(&config, "dados", &page_options).expect("primeira página");
        assert_eq!(page.entries.len(), 1);
        assert_eq!(page.entries[0].name_bytes, vec![b'a', 0xfe]);
        let cursor = page.next_cursor.expect("cursor");

        page_options.cursor = Some(cursor);
        let page = list_directory(&config, "dados", &page_options).expect("segunda página");
        assert_eq!(page.entries.len(), 1);
        assert_eq!(page.entries[0].name_bytes, vec![b'a', 0xff]);
        assert!(page.next_cursor.is_none());
    }

    #[test]
    fn save_temporary_file_starts_at_0600() {
        use std::os::unix::fs::MetadataExt;

        let dir = tempdir().expect("diretório");
        let temporary = private_temp_file(dir.path()).expect("temporário");
        let mode = temporary.as_file().metadata().expect("metadados").mode() & 0o777;

        assert_eq!(
            mode, 0o600,
            "o temporário nunca pode nascer legível por outros"
        );
    }

    #[test]
    fn external_symlink_with_denied_target_is_not_found() {
        let root = tempdir().expect("raiz");
        let outside = tempdir().expect("fora");
        let target = outside.path().join("alvo");
        fs::create_dir(&target).expect("alvo");
        symlink(&target, root.path().join("fuga")).expect("symlink externo");
        symlink(&target, root.path().join("ponte")).expect("primeiro link");
        symlink(root.path().join("ponte"), root.path().join("aninhado")).expect("link aninhado");
        fs::set_permissions(outside.path(), fs::Permissions::from_mode(0o000)).expect("chmod");

        let config = config(root.path(), false);
        let direct = resolve_directory(&config, "dados", "fuga");
        let nested = resolve_directory(&config, "dados", "aninhado");

        fs::set_permissions(outside.path(), fs::Permissions::from_mode(0o700))
            .expect("restaura chmod");

        assert!(
            matches!(direct, Err(BrowseError::NotFound)),
            "symlink externo negado precisa devolver o 404 uniforme: {direct:?}"
        );
        assert!(
            matches!(nested, Err(BrowseError::NotFound)),
            "cadeia de symlinks externos precisa devolver o mesmo 404: {nested:?}"
        );
    }
}
