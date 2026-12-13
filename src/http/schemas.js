import { Ids } from '@atc-web/atc-service-core/ids';

/** JSON Schemas for the HTTP surface. Per-source filters are validated by the source adapter. */
export class Schemas {
  static id = { type: 'string', pattern: Ids.pattern('exp') };
  static source = { type: 'string', pattern: '^atc-[a-z][a-z0-9-]{0,30}$' };
  /** Opaque list cursor; its content is checked by `Paging` (`400 INVALID_CURSOR`). */
  static cursor = { type: 'string', minLength: 1, maxLength: 512 };
  static status = { type: 'string', enum: ['queued', 'running', 'succeeded', 'failed', 'cancelled'] };

  /** CSV output options; `format` must be `csv` (checked by the service: `400 INVALID_OPTIONS`). */
  static csv = { type: 'object', additionalProperties: false, properties: { delimiter: { type: 'string', enum: [',', ';', '\t'] }, bom: { type: 'boolean' } } };

  /** A column selection; keys are checked against the source (`400 INVALID_COLUMNS`). */
  static columns = {
    type: 'array', minItems: 1, maxItems: 64,
    items: { type: 'object', additionalProperties: false, required: ['key'], properties: { key: { type: 'string', minLength: 1, maxLength: 64 }, header: { type: 'string', minLength: 1, maxLength: 200 } } },
  };

  /** What an export is made of; shared by `POST /v1/exports` and schedules. */
  static exportProperties = {
    source: Schemas.source,
    format: { type: 'string', enum: ['csv', 'ndjson', 'xlsx'] },
    filters: { type: 'object', maxProperties: 20, additionalProperties: { type: 'string', maxLength: 254 } },
    csv: Schemas.csv,
    columns: Schemas.columns,
    compress: { type: 'string', enum: ['gzip'] },
    notifyEmail: { type: 'string', format: 'email', maxLength: 254 },
  };

  static create = { type: 'object', additionalProperties: false, required: ['source', 'format'], properties: Schemas.exportProperties };
  static idParams = { type: 'object', properties: { id: Schemas.id }, required: ['id'] };
  static listQuery = {
    type: 'object', additionalProperties: false,
    properties: { status: Schemas.status, source: Schemas.source, limit: { type: 'string', pattern: '^([1-9]|[1-9][0-9]|100)$' }, cursor: Schemas.cursor },
  };
}
