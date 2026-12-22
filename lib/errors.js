export class ApiError extends Error {
  /**
   * @param {number} statusCode
   * @param {string} code
   * @param {string} message
   * @param {Record<string, unknown>} [details]
   */
  constructor(statusCode, code, message, details = undefined) {
    super(message);
    this.name = "ApiError";
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export function toErrorResponse(err) {
  if (err instanceof ApiError) {
    const body = {
      status: false,
      code: err.code,
      message: err.message,
    };
    if (err.details !== undefined) {
      body.details = err.details;
    }
    return { statusCode: err.statusCode, body };
  }

  const message =
    err?.name === "TimeoutError" || err?.name === "AbortError"
      ? "Upstream request timed out"
      : err instanceof Error
        ? err.message
        : "Internal server error";

  const statusCode =
    err?.name === "TimeoutError" || err?.name === "AbortError" ? 504 : 500;

  return {
    statusCode,
    body: {
      status: false,
      code: statusCode === 504 ? "UPSTREAM_TIMEOUT" : "INTERNAL_ERROR",
      message,
    },
  };
}
