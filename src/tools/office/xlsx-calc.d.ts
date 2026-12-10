declare module 'xlsx-calc' {
  import type { WorkBook } from 'xlsx'

  interface RawExpression {
    args: unknown[]
    calc(): unknown
  }

  interface XlsxCalc {
    (workbook: WorkBook, options?: { continue_after_error?: boolean; log_error?: boolean }): void
    import_functions(functions: Record<string, unknown>, options?: { override?: boolean }): void
    import_raw_functions(functions: Record<string, (...args: RawExpression[]) => unknown>): void
  }

  const calculate: XlsxCalc
  export default calculate
}
