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
}

impl ApiError {
    pub fn bad_request(message: &'static str) -> Self {
        Self {
            status: StatusCode::BAD_REQUEST,
            code: "requisicao_invalida",
            message: message.to_string(),
        }
    }

    pub fn unauthorized() -> Self {
        Self {
            status: StatusCode::UNAUTHORIZED,
            code: "nao_autenticado",
            message: "sessão inválida ou expirada".to_string(),
        }
    }

    pub fn invalid_credentials() -> Self {
        Self {
            status: StatusCode::UNAUTHORIZED,
            code: "credenciais_invalidas",
            message: "usuário ou senha inválidos".to_string(),
        }
    }

    pub fn forbidden_csrf() -> Self {
        Self {
            status: StatusCode::FORBIDDEN,
            code: "csrf_invalido",
            message: "token CSRF ausente ou inválido".to_string(),
        }
    }

    pub fn conflict(message: &'static str) -> Self {
        Self {
            status: StatusCode::CONFLICT,
            code: "conflito",
            message: message.to_string(),
        }
    }

    pub fn not_found() -> Self {
        Self {
            status: StatusCode::NOT_FOUND,
            code: "nao_encontrado",
            message: "rota não encontrada".to_string(),
        }
    }

    /// Caminho ausente ou fora da raiz, sem revelar qual dos dois.
    pub fn path_not_found() -> Self {
        Self {
            status: StatusCode::NOT_FOUND,
            code: "caminho_nao_encontrado",
            message: "caminho não encontrado".to_string(),
        }
    }

    pub fn forbidden_path() -> Self {
        Self {
            status: StatusCode::FORBIDDEN,
            code: "acesso_negado",
            message: "permissão negada".to_string(),
        }
    }

    pub fn not_a_directory() -> Self {
        Self {
            status: StatusCode::BAD_REQUEST,
            code: "nao_e_diretorio",
            message: "o caminho não é um diretório".to_string(),
        }
    }

    pub fn not_a_file() -> Self {
        Self {
            status: StatusCode::BAD_REQUEST,
            code: "nao_e_arquivo",
            message: "o caminho não é um arquivo regular".to_string(),
        }
    }

    pub fn read_only_root() -> Self {
        Self {
            status: StatusCode::FORBIDDEN,
            code: "raiz_somente_leitura",
            message: "esta raiz está em modo somente leitura; o editor está desabilitado"
                .to_string(),
        }
    }

    pub fn if_match_required() -> Self {
        Self {
            status: StatusCode::PRECONDITION_REQUIRED,
            code: "if_match_obrigatorio",
            message: "envie o cabeçalho If-Match com o hash atual do arquivo".to_string(),
        }
    }

    pub fn file_too_large(limit: u64, size: u64) -> Self {
        Self {
            status: StatusCode::PAYLOAD_TOO_LARGE,
            code: "arquivo_grande",
            message: format!(
                "o arquivo tem {size} bytes e excede o limite de edição de {limit} bytes; ajuste max_text_file_bytes ou use outro arquivo"
            ),
        }
    }

    pub fn not_editable(reason: &'static str) -> Self {
        Self {
            status: StatusCode::UNSUPPORTED_MEDIA_TYPE,
            code: "arquivo_nao_editavel",
            message: reason.to_string(),
        }
    }

    pub fn too_many_lines(limit: usize) -> Self {
        Self {
            status: StatusCode::PAYLOAD_TOO_LARGE,
            code: "arquivo_grande",
            message: format!(
                "o arquivo tem mais de {limit} linhas; a edição completa não é suportada nesta versão"
            ),
        }
    }

    pub fn payload_too_large(limit: u64) -> Self {
        Self {
            status: StatusCode::PAYLOAD_TOO_LARGE,
            code: "arquivo_grande",
            message: format!(
                "o conteúdo enviado excede o limite de edição de {limit} bytes; ajuste max_text_file_bytes"
            ),
        }
    }

    pub fn scan_limit() -> Self {
        Self {
            status: StatusCode::UNPROCESSABLE_ENTITY,
            code: "limite_de_entradas",
            message: "a pasta tem entradas demais; refine o filtro ou navegue em subpastas"
                .to_string(),
        }
    }

    pub fn scan_timeout() -> Self {
        Self {
            status: StatusCode::UNPROCESSABLE_ENTITY,
            code: "limite_de_tempo",
            message: "a varredura demorou demais; refine o filtro ou tente de novo".to_string(),
        }
    }

    pub fn too_many_streams() -> Self {
        Self {
            status: StatusCode::TOO_MANY_REQUESTS,
            code: "muitas_conexoes_sse",
            message: "limite de conexões de eventos por sessão".to_string(),
        }
    }

    pub fn too_many_attempts() -> Self {
        Self {
            status: StatusCode::TOO_MANY_REQUESTS,
            code: "muitas_tentativas",
            message: "muitas tentativas de login; aguarde um minuto".to_string(),
        }
    }

    pub fn internal() -> Self {
        Self {
            status: StatusCode::INTERNAL_SERVER_ERROR,
            code: "erro_interno",
            message: "erro interno do servidor".to_string(),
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

        (
            self.status,
            Json(json!({
                "error": self.message,
                "code": self.code,
            })),
        )
            .into_response()
    }
}
