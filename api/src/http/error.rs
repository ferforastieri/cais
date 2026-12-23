use axum::{
    Json,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde_json::json;

/// Erro de API com mensagem estável em português e sem detalhe interno.
#[derive(Debug)]
pub struct ApiError {
    status: StatusCode,
    code: &'static str,
    message: String,
    details: Option<serde_json::Value>,
}

impl ApiError {
    pub fn bad_request(message: &'static str) -> Self {
        Self {
            status: StatusCode::BAD_REQUEST,
            code: "requisicao_invalida",
            message: message.to_string(),
            details: None,
        }
    }

    /// Erro 400 com mensagem de validação já montada, sem detalhe interno.
    pub fn invalid_request(message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::BAD_REQUEST,
            code: "requisicao_invalida",
            message: message.into(),
            details: None,
        }
    }

    pub fn invalid_name(message: &'static str) -> Self {
        Self {
            status: StatusCode::BAD_REQUEST,
            code: "nome_invalido",
            message: message.to_string(),
            details: None,
        }
    }

    pub fn destination_conflict(existing: String) -> Self {
        Self {
            status: StatusCode::CONFLICT,
            code: "conflito_destino",
            message: "o destino já existe; escolha recusar, renomear ou sobrescrever".to_string(),
            details: Some(json!({ "existing": existing })),
        }
    }

    pub fn missing_parent() -> Self {
        Self {
            status: StatusCode::CONFLICT,
            code: "pasta_de_origem_ausente",
            message: "a pasta de origem não existe mais; crie a pasta antes de restaurar"
                .to_string(),
            details: None,
        }
    }

    pub fn no_space(required: u64, available: u64) -> Self {
        Self {
            status: StatusCode::INSUFFICIENT_STORAGE,
            code: "espaco_insuficiente",
            message: format!(
                "espaço insuficiente: a operação precisa de {required} bytes e há {available} disponíveis"
            ),
            details: Some(json!({ "required": required, "available": available })),
        }
    }

    pub fn upload_offset(offset: u64) -> Self {
        Self {
            status: StatusCode::CONFLICT,
            code: "offset_incorreto",
            message: "o deslocamento enviado não bate com o servidor; retome pelo offset atual"
                .to_string(),
            details: Some(json!({ "offset": offset })),
        }
    }

    pub fn upload_expired() -> Self {
        Self {
            status: StatusCode::GONE,
            code: "upload_expirado",
            message: "este upload expirou; comece de novo".to_string(),
            details: None,
        }
    }

    pub fn upload_incomplete(offset: u64) -> Self {
        Self {
            status: StatusCode::CONFLICT,
            code: "upload_incompleto",
            message: "o arquivo ainda não foi enviado por inteiro".to_string(),
            details: Some(json!({ "offset": offset })),
        }
    }

    pub fn upload_busy() -> Self {
        Self {
            status: StatusCode::CONFLICT,
            code: "upload_em_andamento",
            message: "outro envio deste arquivo está em andamento; tente de novo em instantes"
                .to_string(),
            details: None,
        }
    }

    pub fn upload_changed() -> Self {
        Self {
            status: StatusCode::CONFLICT,
            code: "upload_alterado",
            message: "o temporário do upload mudou no disco; reinicie o envio".to_string(),
            details: None,
        }
    }

    pub fn copy_integrity() -> Self {
        Self {
            status: StatusCode::CONFLICT,
            code: "copia_incompleta",
            message: "a cópia não pôde ser confirmada; a origem foi preservada".to_string(),
            details: None,
        }
    }

    pub fn removal_aborted() -> Self {
        Self {
            status: StatusCode::CONFLICT,
            code: "remocao_abortada",
            message: "a remoção foi interrompida porque a árvore mudou; o restante foi preservado"
                .to_string(),
            details: None,
        }
    }

    pub fn metadata_not_preserved() -> Self {
        Self {
            status: StatusCode::CONFLICT,
            code: "metadados_nao_preservados",
            message:
                "não foi possível preservar dono, modo ou ACL do arquivo substituído; a sobrescrita foi recusada"
                    .to_string(),
            details: None,
        }
    }

    pub fn mount_point() -> Self {
        Self {
            status: StatusCode::CONFLICT,
            code: "ponto_de_montagem",
            message: "a operação atravessaria um ponto de montagem; nada foi alterado".to_string(),
            details: None,
        }
    }

    /// Outra geração da mesma busca começou; esta resposta não deve ser usada.
    pub fn stale_search() -> Self {
        Self {
            status: StatusCode::CONFLICT,
            code: "busca_antiga",
            message: "uma busca mais nova já começou; esta foi cancelada".to_string(),
            details: None,
        }
    }

    pub fn search_busy() -> Self {
        Self {
            status: StatusCode::TOO_MANY_REQUESTS,
            code: "busca_ocupada",
            message:
                "já há buscas demais em andamento; pare uma busca ou tente de novo em instantes"
                    .to_string(),
            details: None,
        }
    }

    pub fn search_not_started() -> Self {
        Self {
            status: StatusCode::UNPROCESSABLE_ENTITY,
            code: "limite_tempo",
            message: "a busca não conseguiu ler a pasta dentro do tempo; aumente search_timeout_ms ou refine o termo".to_string(),
            details: None,
        }
    }

    pub fn search_page_limit() -> Self {
        Self {
            status: StatusCode::UNPROCESSABLE_ENTITY,
            code: "limite_de_paginas",
            message: "esta busca atingiu o limite de páginas; refine o termo para começar outra"
                .to_string(),
            details: None,
        }
    }

    pub fn listing_busy() -> Self {
        Self {
            status: StatusCode::TOO_MANY_REQUESTS,
            code: "listagem_ocupada",
            message: "já há pastas demais carregando; aguarde a listagem atual terminar"
                .to_string(),
            details: None,
        }
    }

    pub fn listing_cancelled() -> Self {
        Self {
            status: StatusCode::REQUEST_TIMEOUT,
            code: "listagem_cancelada",
            message: "a listagem foi interrompida; recarregue a pasta".to_string(),
            details: None,
        }
    }

    pub fn unsupported(message: &'static str) -> Self {
        Self {
            status: StatusCode::UNPROCESSABLE_ENTITY,
            code: "operacao_nao_suportada",
            message: message.to_string(),
            details: None,
        }
    }

    pub fn too_large(limit: u64, size: u64) -> Self {
        Self {
            status: StatusCode::PAYLOAD_TOO_LARGE,
            code: "arquivo_grande",
            message: format!("o arquivo tem {size} bytes e excede o limite de {limit} bytes"),
            details: Some(json!({ "limit": limit, "size": size })),
        }
    }

    pub fn invalid_policy() -> Self {
        Self {
            status: StatusCode::BAD_REQUEST,
            code: "politica_invalida",
            message: "on_conflict precisa ser refuse, rename ou overwrite".to_string(),
            details: None,
        }
    }

    pub fn unauthorized() -> Self {
        Self {
            status: StatusCode::UNAUTHORIZED,
            code: "nao_autenticado",
            message: "sessão inválida ou expirada".to_string(),
            details: None,
        }
    }

    pub fn invalid_credentials() -> Self {
        Self {
            status: StatusCode::UNAUTHORIZED,
            code: "credenciais_invalidas",
            message: "usuário ou senha inválidos".to_string(),
            details: None,
        }
    }

    pub fn forbidden_csrf() -> Self {
        Self {
            status: StatusCode::FORBIDDEN,
            code: "csrf_invalido",
            message: "token CSRF ausente ou inválido".to_string(),
            details: None,
        }
    }

    /// O harness externo não respondeu ou recusou a operação.
    pub fn harness(message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::BAD_GATEWAY,
            code: "harness_fora",
            message: message.into(),
            details: None,
        }
    }

    pub fn conflict(message: &'static str) -> Self {
        Self {
            status: StatusCode::CONFLICT,
            code: "conflito",
            message: message.to_string(),
            details: None,
        }
    }

    pub fn not_found() -> Self {
        Self {
            status: StatusCode::NOT_FOUND,
            code: "nao_encontrado",
            message: "rota não encontrada".to_string(),
            details: None,
        }
    }

    /// Caminho ausente ou fora da raiz, sem revelar qual dos dois.
    pub fn path_not_found() -> Self {
        Self {
            status: StatusCode::NOT_FOUND,
            code: "caminho_nao_encontrado",
            message: "caminho não encontrado".to_string(),
            details: None,
        }
    }

    pub fn forbidden_path() -> Self {
        Self {
            status: StatusCode::FORBIDDEN,
            code: "acesso_negado",
            message: "permissão negada".to_string(),
            details: None,
        }
    }

    pub fn not_a_directory() -> Self {
        Self {
            status: StatusCode::BAD_REQUEST,
            code: "nao_e_diretorio",
            message: "o caminho não é um diretório".to_string(),
            details: None,
        }
    }

    pub fn not_a_file() -> Self {
        Self {
            status: StatusCode::BAD_REQUEST,
            code: "nao_e_arquivo",
            message: "o caminho não é um arquivo regular".to_string(),
            details: None,
        }
    }

    pub fn read_only_root() -> Self {
        Self {
            status: StatusCode::FORBIDDEN,
            code: "raiz_somente_leitura",
            message: "esta raiz está em modo somente leitura; a operação está desabilitada"
                .to_string(),
            details: None,
        }
    }

    pub fn if_match_required() -> Self {
        Self {
            status: StatusCode::PRECONDITION_REQUIRED,
            code: "if_match_obrigatorio",
            message: "envie o cabeçalho If-Match com o hash atual do arquivo".to_string(),
            details: None,
        }
    }

    pub fn file_too_large(limit: u64, size: u64) -> Self {
        Self {
            status: StatusCode::PAYLOAD_TOO_LARGE,
            code: "arquivo_grande",
            message: format!(
                "o arquivo tem {size} bytes e excede o limite de edição de {limit} bytes; ajuste max_text_file_bytes ou use outro arquivo"
            ),
            details: None,
        }
    }

    pub fn not_editable(reason: &'static str) -> Self {
        Self {
            status: StatusCode::UNSUPPORTED_MEDIA_TYPE,
            code: "arquivo_nao_editavel",
            message: reason.to_string(),
            details: None,
        }
    }

    pub fn too_many_lines(limit: usize) -> Self {
        Self {
            status: StatusCode::PAYLOAD_TOO_LARGE,
            code: "arquivo_grande",
            message: format!(
                "o arquivo tem mais de {limit} linhas; a edição completa não é suportada nesta versão"
            ),
            details: None,
        }
    }

    pub fn payload_too_large(limit: u64) -> Self {
        Self {
            status: StatusCode::PAYLOAD_TOO_LARGE,
            code: "arquivo_grande",
            message: format!(
                "o conteúdo enviado excede o limite de edição de {limit} bytes; ajuste max_text_file_bytes"
            ),
            details: None,
        }
    }

    pub fn scan_limit() -> Self {
        Self {
            status: StatusCode::UNPROCESSABLE_ENTITY,
            code: "limite_de_entradas",
            message: "a pasta tem entradas demais; refine o filtro ou navegue em subpastas"
                .to_string(),
            details: None,
        }
    }

    pub fn scan_timeout() -> Self {
        Self {
            status: StatusCode::UNPROCESSABLE_ENTITY,
            code: "limite_de_tempo",
            message: "a varredura demorou demais; refine o filtro ou tente de novo".to_string(),
            details: None,
        }
    }

    pub fn too_many_streams() -> Self {
        Self {
            status: StatusCode::TOO_MANY_REQUESTS,
            code: "muitas_conexoes_sse",
            message: "limite de conexões de eventos por sessão".to_string(),
            details: None,
        }
    }

    pub fn too_many_attempts() -> Self {
        Self {
            status: StatusCode::TOO_MANY_REQUESTS,
            code: "muitas_tentativas",
            message: "muitas tentativas de login; aguarde um minuto".to_string(),
            details: None,
        }
    }

    pub fn internal() -> Self {
        Self {
            status: StatusCode::INTERNAL_SERVER_ERROR,
            code: "erro_interno",
            message: "erro interno do servidor".to_string(),
            details: None,
        }
    }

    /// Converte falha de banco sem expor SQL, caminho ou valor no corpo.
    pub fn database(error: rusqlite::Error) -> Self {
        tracing::debug!(error = %error, "falha ao acessar o banco");
        Self::internal()
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        if self.status.is_server_error() {
            tracing::error!(codigo = self.code, "erro interno na API");
        }

        let mut body = json!({
            "error": self.message,
            "code": self.code,
        });
        if let Some(details) = self.details
            && let Some(object) = details.as_object()
        {
            for (key, value) in object {
                body[key] = value.clone();
            }
        }

        (self.status, Json(body)).into_response()
    }
}
