export class AppError extends Error {
  readonly code: string
  readonly status: number

  constructor(code: string, message: string, status = 500) {
    super(message)
    this.name = 'AppError'
    this.code = code
    this.status = status
  }
}

export function errorBody(error: unknown): { status: number; code: string; message: string } {
  if (error instanceof AppError) {
    return { status: error.status, code: error.code, message: error.message }
  }
  return {
    status: 500,
    code: 'internal_error',
    message: '服务暂时不可用，请稍后重试',
  }
}
