//! The response a handler returns. The pipeline adds the correlation id, the security headers and CORS; the server adds the framing.

use pso_core::Problem;
use pso_json::ToJson;

use crate::headers::Headers;

/// What a handler returns: a response, or a problem the pipeline answers with its Problem Details body.
pub type HandlerResult = Result<Response, Problem>;

/// An HTTP response.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Response {
    pub(crate) status: u16,
    pub(crate) headers: Headers,
    pub(crate) body: Vec<u8>,
}

impl Response {
    /// An empty response with `status`.
    pub fn new(status: u16) -> Response {
        Response { status, headers: Headers::new(), body: Vec::new() }
    }

    /// `status` with `value` as JSON.
    pub fn json<T: ToJson + ?Sized>(status: u16, value: &T) -> Response {
        Response::bytes(status, "application/json", value.to_json().to_json_string().into_bytes())
    }

    /// `200` with `value` as JSON.
    pub fn ok<T: ToJson + ?Sized>(value: &T) -> Response {
        Response::json(200, value)
    }

    /// `201` with the new resource's `Location` and `value` as JSON.
    pub fn created<T: ToJson + ?Sized>(location: &str, value: &T) -> Response {
        Response::json(201, value).header("location", location)
    }

    /// `204` without a body.
    pub fn no_content() -> Response {
        Response::new(204)
    }

    /// `status` with a body of `content_type`.
    pub fn bytes(status: u16, content_type: &str, body: Vec<u8>) -> Response {
        let mut headers = Headers::new();
        headers.set("content-type", content_type);
        Response { status, headers, body }
    }

    /// Sets a header.
    #[must_use]
    pub fn header(mut self, name: &str, value: &str) -> Response {
        self.headers.set(name, value);
        self
    }

    /// The status.
    pub fn status(&self) -> u16 {
        self.status
    }

    /// The header fields.
    pub fn headers(&self) -> &Headers {
        &self.headers
    }

    /// The body.
    pub fn body(&self) -> &[u8] {
        &self.body
    }
}

/// The reason phrase of a status (only informative; clients read the number).
pub fn reason(status: u16) -> &'static str {
    match status {
        100 => "Continue",
        200 => "OK",
        201 => "Created",
        202 => "Accepted",
        204 => "No Content",
        301 => "Moved Permanently",
        302 => "Found",
        304 => "Not Modified",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        409 => "Conflict",
        413 => "Content Too Large",
        414 => "URI Too Long",
        415 => "Unsupported Media Type",
        417 => "Expectation Failed",
        422 => "Unprocessable Content",
        429 => "Too Many Requests",
        431 => "Request Header Fields Too Large",
        500 => "Internal Server Error",
        501 => "Not Implemented",
        502 => "Bad Gateway",
        503 => "Service Unavailable",
        504 => "Gateway Timeout",
        505 => "HTTP Version Not Supported",
        _ => "Unknown",
    }
}
