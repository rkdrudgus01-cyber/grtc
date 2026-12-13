(function () {
  "use strict";

  const GRTC_XLS_MAX_ROWS = 100000;
  const GRTC_XLS_MAX_COLUMNS = 200;
  const GRTC_XLS_MAX_NONEMPTY_CELLS = 1000000;
  const GRTC_XLS_MAX_DENSE_CELLS = 1000000;
  const GRTC_XLS_MAX_DECODED_CHARS = 8 * 1024 * 1024;
  const GRTC_XLS_MAX_CELL_CHARS = 32767;
  const GRTC_XLS_SAFE_ERROR = "파일을 안전하게 읽을 수 없습니다. 파일 형식과 크기를 확인해 주세요.";

  function normalizeCell(value) {
    if (value === undefined || value === null) return "";
    if (value instanceof Date) return value.toISOString();
    return String(value);
  }

  function selectSheet(workbook) {
    for (const name of workbook.SheetNames || []) {
      const sheet = workbook.Sheets[name];
      if (sheet && Object.keys(sheet).some(key => key[0] !== "!" && normalizeCell(window.XLSX.utils.format_cell(sheet[key])).trim().length > 0)) return sheet;
    }
    const firstName = workbook.SheetNames && workbook.SheetNames[0];
    return firstName ? workbook.Sheets[firstName] : null;
  }

  function boundedCell(reference) {
    if (typeof reference !== "string" || !/^[A-Z]{1,3}[1-9][0-9]{0,6}$/.test(reference)) {
      throw new Error("invalid_cell_reference");
    }
    const cell = window.XLSX.utils.decode_cell(reference);
    if (cell.r >= GRTC_XLS_MAX_ROWS || cell.c >= GRTC_XLS_MAX_COLUMNS) {
      throw new Error("coordinate_limit");
    }
    return cell;
  }

  function boundedRange(reference) {
    if (typeof reference !== "string") throw new Error("invalid_range");
    const parts = reference.split(":");
    if (parts.length > 2) throw new Error("invalid_range");
    const start = boundedCell(parts[0]);
    const end = boundedCell(parts[parts.length - 1]);
    if (start.r > end.r || start.c > end.c) throw new Error("reversed_range");
    return { s: start, e: end };
  }

  function enforceWorkbookBounds(workbook) {
    let denseCells = 0;
    let nonEmptyCells = 0;
    let decodedChars = 0;
    for (const name of workbook.SheetNames || []) {
      const sheet = workbook.Sheets[name];
      if (!sheet) throw new Error("missing_sheet");
      const range = sheet["!ref"] === undefined ? null : boundedRange(sheet["!ref"]);
      if (sheet["!fullref"] !== undefined) {
        const full = boundedRange(sheet["!fullref"]);
        if (!range || full.s.r !== range.s.r || full.s.c !== range.s.c || full.e.r !== range.e.r || full.e.c !== range.e.c) {
          throw new Error("truncated_sheet");
        }
      }
      if (range) {
        denseCells += (range.e.r + 1) * (range.e.c + 1);
        if (denseCells > GRTC_XLS_MAX_DENSE_CELLS) throw new Error("dense_cell_limit");
      }
      for (const key of Object.keys(sheet)) {
        if (key[0] === "!") continue;
        const position = boundedCell(key);
        if (!range || position.r < range.s.r || position.c < range.s.c || position.r > range.e.r || position.c > range.e.c) {
          throw new Error("cell_outside_range");
        }
        const cell = sheet[key];
        if (!cell || typeof cell !== "object") throw new Error("invalid_cell");
        if (cell.f !== undefined || cell.F !== undefined) throw new Error("formula_cell_unsupported");
        const characters = Math.max(normalizeCell(cell.v).length, normalizeCell(window.XLSX.utils.format_cell(cell)).length);
        if (characters > GRTC_XLS_MAX_CELL_CHARS) throw new Error("cell_chars_limit");
        if (characters > 0) nonEmptyCells += 1;
        decodedChars += characters;
        if (nonEmptyCells > GRTC_XLS_MAX_NONEMPTY_CELLS) throw new Error("nonempty_cell_limit");
        if (decodedChars > GRTC_XLS_MAX_DECODED_CHARS) throw new Error("decoded_chars_limit");
      }
    }
  }

  function preserveOperationNumbers(sheet, date1904) {
    const keys = Object.keys(sheet).filter(key => key[0] !== "!");
    let headerRow = Infinity;
    let headers = [];
    for (const key of keys) {
      const value = normalizeCell(window.XLSX.utils.format_cell(sheet[key])).trim().toUpperCase();
      if (!value) continue;
      const position = window.XLSX.utils.decode_cell(key);
      if (position.r > headerRow) continue;
      if (position.r < headerRow) { headerRow = position.r; headers = []; }
      headers[position.c] = value;
    }
    // Mirror the required-header contract in OperationColumns. An unrelated
    // LAST_TIME must never displace the supported "Recorded TIME" column.
    const aliases = new Map([["RECORDED TIME","TIME"], ["NEXTSTA(CODE)","NEXTSTA"],
      ["DIST(M)","DIST"], ["VEL(KM/H)","VEL"], ["ADC(SIGNAL)","ADC"]]);
    headers = headers.map(value => aliases.get(value) || value);
    if (!["TIME", "NEXTSTA", "DIST", "VEL", "ADC"].every(name =>
      headers.indexOf(name) !== -1 && headers.indexOf(name) === headers.lastIndexOf(name))) return;
    const timeColumn = headers.indexOf("TIME");
    const dateColumns = new Set(["DATE", "운행일자", "일자", "날짜"]);
    const masks = new Map();
    function maskFor(code) {
      if (!masks.has(code)) {
        const tokens = code && window.XLSX.SSF.is_date(code) ?
          code.replace(/"[^"]*(?:"|$)|\[[^\]]*(?:\]|$)|\\./g, "") : "";
        masks.set(code, {calendar: /[dy]/i.test(tokens), clock: /[hs]/i.test(tokens),
          elapsed: /\[[hms]+\]/i.test(code || "")});
      }
      return masks.get(code);
    }
    for (const key of keys) {
      const cell = sheet[key];
      if (cell.t !== "n" || typeof cell.v !== "number") continue;
      const position = window.XLSX.utils.decode_cell(key);
      if (position.r <= headerRow) continue;
      if (position.c === timeColumn) {
        // Numeric clock cells hold their actual precision independently of
        // the Excel display mask. General numeric/compact exports keep it.
        if (cell.v >= 0 && cell.z) {
          const mask = maskFor(cell.z);
          if (mask.clock && !mask.calendar && !(cell.v >= 1 && mask.elapsed)) {
            const ms = Math.round((cell.v % 1) * 86400000) % 86400000;
            const shown = /^(\d{1,2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?$/.exec(cell.w || "");
            if (shown && Number(shown[1]) < 24 && Number(shown[2]) < 60 && Number(shown[3]) < 60 &&
                ((Number(shown[1]) * 60 + Number(shown[2])) * 60 + Number(shown[3])) * 1000 +
                  Number((shown[4] || "").padEnd(3, "0")) === ms) continue;
            const pad = n => String(n).padStart(2, "0");
            cell.w = pad(Math.floor(ms / 3600000)) + ":" + pad(Math.floor(ms / 60000) % 60) +
              ":" + pad(Math.floor(ms / 1000) % 60) + (ms % 1000 ? "." + String(ms % 1000).padStart(3, "0") : "");
          }
        }
        continue;
      }
      cell.w = String(cell.v);
      if (dateColumns.has(headers[position.c]) && cell.z) {
        // A clock-only format in a DATE column does not establish a day.
        if (!maskFor(cell.z).calendar) continue;
        const d = window.XLSX.SSF.parse_date_code(cell.v, {date1904});
        if (d && d.d > 0) cell.w = String(d.y).padStart(4, "0") + "-" +
          String(d.m).padStart(2, "0") + "-" + String(d.d).padStart(2, "0");
      }
    }
  }


  // The upstream workbook scanner can mistake an XML comment/extension for
  // workbookPr. If it disagrees with the validated OOXML epoch, even a typed
  // ISO cell may already have been translated to the wrong numeric serial.
  function reconciledWorkbook(base64, options, expected) {
    const X = window.XLSX;
    const archive = X.CFB.read(base64, {type: "base64"});
    const part = X.CFB.find(archive, "/xl/workbook.xml");
    if (!part || !part.content) throw new Error("missing_workbook_properties");
    const xml = new TextDecoder("utf-8", {fatal: true}).decode(part.content);
    const corrected = xml.replace(/<(?:[\w.-]+:)?workbookPr(?=[\s/>])[^<>]*>/g, tag =>
      tag.replace(/(\sdate1904\s*=\s*)(["'])[^"']*\2/g,
        (_, attr, quote) => attr + quote + (expected ? "1" : "0") + quote));
    if (corrected === xml) throw new Error("ambiguous_workbook_calendar");
    // Work on the in-memory workbook metadata only. No sheet or original
    // file is changed. parse_zip uses the very same pinned worksheet decoder.
    part.content = new TextEncoder().encode(corrected);
    part.size = part.content.length;
    const result = X.parse_zip(archive, options);
    if ((result.Workbook?.WBProps?.date1904 === true) !== expected)
      throw new Error("ambiguous_workbook_calendar");
    return result;
  }

  window.grtcCanReadLegacyXls = function () {
    return !!(window.XLSX && window.XLSX.read && window.XLSX.utils);
  };

  window.grtcReadXlsRowsFromBase64 = function (base64, reviewLegacyFailure, sheetName, temporalCells, xlsxDate1904) {
    return new Promise(function (resolve, reject) {
      setTimeout(function () {
        try {
          if (!window.grtcCanReadLegacyXls()) {
            throw new Error("XLS parser is not loaded");
          }
          const options = {
              type: "base64",
              raw: false,
              cellDates: false,
              cellNF: true,
              bookVBA: false,
              cellFormula: true,
              sheetRows: GRTC_XLS_MAX_ROWS + 1,
          };
          let workbook;
          try {
            workbook = window.XLSX.read(base64, options);
          } catch (error) {
            // A legacy decoder TypeError yields no rows. Resource and policy
            // failures (including the bounds checks below) remain fatal.
            if (reviewLegacyFailure === true && error instanceof TypeError) {
              resolve("legacy_decode_unreadable");
              return;
            }
            throw error;
          }
          enforceWorkbookBounds(workbook);
          if (typeof xlsxDate1904 === "boolean" &&
              (workbook.Workbook?.WBProps?.date1904 === true) !== xlsxDate1904) {
            workbook = null;
            workbook = reconciledWorkbook(base64, options, xlsxDate1904);
            enforceWorkbookBounds(workbook);
          }
          const sheet = temporalCells ? workbook.Sheets[sheetName] : selectSheet(workbook);
          if (!sheet) {
            throw new Error("No worksheet found");
          }
          preserveOperationNumbers(sheet, typeof xlsxDate1904 === "boolean" ? xlsxDate1904 :
            workbook.Workbook?.WBProps?.date1904 === true);
          if (temporalCells) {
            resolve(temporalCells.map(key => {
              boundedCell(key);
              if (!Object.hasOwn(sheet, key)) throw new Error("missing_temporal_cell");
              return normalizeCell(window.XLSX.utils.format_cell(sheet[key]));
            }));
            return;
          }
          const rows = window.XLSX.utils.sheet_to_json(sheet, {
            header: 1,
            raw: false,
            defval: "",
            blankrows: false,
          });
          resolve(rows.filter(function (row) {
            return row.some(function (value) { return normalizeCell(value).trim().length > 0; });
          }).map(function (row) {
            return row.map(normalizeCell);
          }));
        } catch (error) {
          reject(GRTC_XLS_SAFE_ERROR);
        }
      }, 0);
    });
  };
})();
