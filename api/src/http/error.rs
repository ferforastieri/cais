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
    message: &'static str,
}

impl ApiError {
    pub fn bad_request(message: &'static str) -> Self {
        Self {
            status: StatusCode::BAD_REQUEST,
            code: "requisicao_invalida",
            message,
        }
    }

    pub fn unauthorized() -> Self {
        Self {
            status: StatusCode::UNAUTHORIZED,
            code: "nao_autenticado",
            message: "sessão inválida ou expirada",
        }
    }

    pub fn invalid_credentials() -> Self {
        Self {
            status: StatusCode::UNAUTHORIZED,
            code: "credenciais_invalidas",
            message: "usuário ou senha inválidos",
        }
    }

    pub fn forbidden_csrf() -> Self {
        Self {
            status: StatusCode::FORBIDDEN,
            code: "csrf_invalido",
            message: "token CSRF ausente ou inválido",
        }
    }

    pub fn conflict(message: &'static str) -> Self {
        Self {
            status: StatusCode::CONFLICT,
            code: "conflito",
            message,
        }
    }

    pub fn not_found() -> Self {
        Self {
            status: StatusCode::NOT_FOUND,
            code: "nao_encontrado",
            message: "rota não encontrada",
        }
    }

    pub fn too_many_attempts() -> Self {
        Self {
            status: StatusCode::TOO_MANY_REQUESTS,
            code: "muitas_tentativas",
            message: "muitas tentativas de login; aguarde um minuto",
        }
    }

    pub fn internal() -> Self {
        Self {
            status: StatusCode::INTERNAL_SERVER_ERROR,
            code: "erro_interno",
            message: "erro interno do servidor",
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
