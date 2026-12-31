import type { ParsedWorkbook } from "../state/types";
import type { ExcelRequest, ExcelResponse } from "../workers/excel.worker";

/**
 * Finds the links of a spreadsheet in a Web Worker, so the window stays responsive.
 * Takes over `data`. Rejects with an Error that has a message for the user.
 */
export function parseExcel(data: ArrayBuffer): Promise<ParsedWorkbook> {
  return new Promise<ParsedWorkbook>((resolve, reject) => {
    const worker = new Worker(new URL("../workers/excel.worker.ts", import.meta.url), { type: "module" });
    const fail = (message: string): void => {
      worker.terminate();
      reject(new Error(message));
    };
    worker.onmessage = (event: MessageEvent<ExcelResponse>) => {
      if (event.data.ok) {
        worker.terminate();
        resolve(event.data.workbook);
      } else {
        fail(event.data.message);
      }
    };
    worker.onerror = () => fail("This file could not be read");
    worker.onmessageerror = () => fail("This file could not be read");
    const request: ExcelRequest = { data };
    worker.postMessage(request, [data]);
  });
}
