import { DAMAGED_MESSAGE, readWorkbook } from "../lib/readWorkbook";
import type { ParsedWorkbook } from "../state/types";

export interface ExcelRequest {
  data: ArrayBuffer;
}

export type ExcelResponse = { ok: true; workbook: ParsedWorkbook } | { ok: false; message: string };

function handle(data: ArrayBuffer): ExcelResponse {
  try {
    return { ok: true, workbook: readWorkbook(data) };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : DAMAGED_MESSAGE };
  }
}

self.onmessage = (event: MessageEvent<ExcelRequest>) => {
  self.postMessage(handle(event.data.data));
};
