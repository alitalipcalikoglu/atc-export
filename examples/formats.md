# CSV, NDJSON and XLSX output

## CSV

RFC 4180: a header row with the source's `columns`, CRLF line ends, UTF-8. A cell is quoted when it contains `,` `"` CR or LF or has leading/trailing spaces; quotes are doubled.

```
id,email,name,status
u1,ada@example.com,"Lovelace, Ada",active
u2,bob@example.com,"Bob ""the builder""",active
```

**Formula-injection guard.** A spreadsheet treats a cell starting with `=`, `+`, `-` or `@` as a formula, and `|` starts a DDE call in older Excel. Every string cell that starts with one of those (also after leading spaces), or with a tab or CR, gets a `'` prefix:

```
u3,eve@example.com,'=HYPERLINK("http://evil","click"),active
```

Control characters other than tab, CR and LF are removed before the check, so `"\u0001=1+1"` is written as `'=1+1`. Numbers and booleans are written as they are: `-5` from a numeric field is data. A string `"-5"` is still a string and gets the prefix.

Arrays and objects (tags, environments, meta) become one JSON cell: `"[""promo"",""q4""]"`. Missing values are empty cells.

## CSV options: delimiter and BOM

Excel in a `,`-decimal locale (Turkish, German, ...) expects `;` between fields and opens a UTF-8 file as UTF-8 only when it starts with a byte order mark. Ask for both at creation:

```bash
ecurl -X POST $EXPORT/v1/exports -d '{ "source": "atc-auth", "format": "csv", "csv": { "delimiter": ";", "bom": true } }'
```

The job echoes the options with the defaults filled in (`"csv": { "delimiter": ";", "bom": true }`; `null` for NDJSON), and the file starts with `EF BB BF` followed by `id;email;name;...`. A cell containing the chosen delimiter is quoted, as a `,` cell is with the default. Allowed delimiters: `,` (default), `;`, `\t`. `csv` with `"format": "ndjson"` is `400 INVALID_OPTIONS`. Pitfall: the BOM is three bytes a program reading the file must skip; leave `bom` off for files meant for other services.

## NDJSON

One JSON object per line (`\n`), with the same keys as the CSV columns but nested values kept as JSON. Not guarded: NDJSON is read by programs, not spreadsheets.

```
{"seq":1,"id":"e1","at":"2026-10-01T08:00:00.000Z","source":"atc-auth","action":"atc-auth.login","outcome":"failure","actorType":"user","actorId":"u1","meta":{"reason":"bad_password"}}
```

## XLSX

```bash
ecurl -X POST $EXPORT/v1/exports -d '{ "source": "atc-auth", "format": "xlsx" }'
```

The file is `auth-export-2026-12-13-exp_….xlsx`: a workbook with one sheet named `Export`, the header row in bold and frozen. Cell types follow the values:

| Value | Cell |
|---|---|
| finite number (`42`, `-5.25`) | number |
| `true` / `false` | boolean |
| ISO UTC date-time (`2026-01-01T12:00:00.000Z`) | date cell, `yyyy-mm-dd hh:mm:ss` |
| ISO date (`2026-01-01`) | date cell, short date format |
| any other string, arrays and objects (as JSON) | inline text |
| `null` / missing | empty cell |

Text is never a formula in XLSX (inline strings are not evaluated), so the CSV `'` guard is not applied. Line breaks are kept exactly (a carriage return is written as `&#13;`, so `\r\n` in a value is still `\r\n` when the file is read back); characters XML cannot carry (other control characters, lone surrogates) are dropped, and text longer than 32 767 characters (Excel's cell limit) is cut. Date-times are shown in UTC.

Limits: one sheet holds 1 048 576 rows, so an XLSX export stops at 1 048 575 data rows with `TOO_MANY_ROWS` even when `EXPORT_MAX_ROWS` is higher; the archive is plain ZIP, so it must stay under 4 GiB (`TOO_LARGE`). `csv` options and `compress` are refused with XLSX (`400 INVALID_OPTIONS`).

Pitfall: atc-media must recognise the file. atc-media 1.39 sniffs no ZIP type, so the upload is refused and the job fails with `MEDIA_ERROR` (permanent) until media accepts `application/vnd.openxmlformats-officedocument.spreadsheetml.sheet`.

## Choosing columns

```bash
ecurl -X POST $EXPORT/v1/exports -d '{
  "source": "atc-auth", "format": "csv",
  "columns": [{ "key": "email", "header": "E-mail" }, { "key": "createdAt", "header": "Signed up" }, { "key": "status" }]
}'
```

```
E-mail,Signed up,status
ada@example.com,2026-01-01T00:00:00.000Z,active
```

The keys are the source's `columns` from `GET /v1/sources`, in the order you want them; `header` renames the header cell (CSV and XLSX) and defaults to the key. NDJSON writes only the chosen keys. An unknown key or a key listed twice is `400 INVALID_COLUMNS` with `details.allowed`. The job echoes `columns` with the headers filled in (`null` when every column is exported).

## gzip

```bash
ecurl -X POST $EXPORT/v1/exports -d '{ "source": "atc-audit", "format": "ndjson", "compress": "gzip" }'
```

The stored file is `audit-export-…-exp_….ndjson.gz`, gzip data itself (media stores it as `application/gzip`; no `Content-Encoding` is involved, so a browser saves it as it is). `progress.bytes` is the compressed size once the job succeeded; `EXPORT_MAX_BYTES` counts the uncompressed bytes. atc-media must list `application/gzip` in `ALLOWED_TYPES`. Read it with `gunzip -c file.ndjson.gz | head`.

## Empty exports

A CSV or XLSX export with no rows is a file with only the header. An NDJSON export with no rows succeeds with `progress.rows: 0` and no file; `download` answers `409 NO_FILE`.

## Limits

`EXPORT_MAX_ROWS` (1 000 000) and `EXPORT_MAX_BYTES` (256 MiB) stop an export with `TOO_MANY_ROWS` / `TOO_LARGE`; nothing partial is stored. Narrow the filters instead of raising the limits past atc-media's `MAX_UPLOAD_BYTES`.
