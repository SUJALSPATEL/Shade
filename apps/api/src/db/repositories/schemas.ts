import { newId } from '@shade/shared';
import type { ExtractionSchema, SchemaField } from '@shade/shared';
import { query } from '../client.js';

interface SchemaRow {
  id: string;
  name: string;
  description: string | null;
  fields: SchemaField[];
  created_at: Date;
  updated_at: Date;
}

const toSchema = (row: SchemaRow): ExtractionSchema => ({
  id: row.id,
  name: row.name,
  description: row.description,
  fields: row.fields,
  createdAt: row.created_at.toISOString(),
  updatedAt: row.updated_at.toISOString(),
});

export interface SchemaInput {
  name: string;
  description?: string | null;
  fields: SchemaField[];
}

export async function listSchemas(userId: string): Promise<ExtractionSchema[]> {
  const result = await query<SchemaRow>(
    'SELECT * FROM extraction_schemas WHERE user_id = $1 ORDER BY updated_at DESC LIMIT 200',
    [userId],
  );
  return result.rows.map(toSchema);
}

export async function createSchema(userId: string, input: SchemaInput): Promise<ExtractionSchema> {
  const result = await query<SchemaRow>(
    `INSERT INTO extraction_schemas (id, user_id, name, description, fields)
     VALUES ($1, $2, $3, $4, $5) RETURNING *`,
    [newId('schema'), userId, input.name, input.description ?? null, JSON.stringify(input.fields)],
  );
  const row = result.rows[0];
  if (!row) throw new Error('Schema insert returned no row');
  return toSchema(row);
}

export async function updateSchema(id: string, userId: string, input: SchemaInput): Promise<ExtractionSchema | null> {
  const result = await query<SchemaRow>(
    `UPDATE extraction_schemas SET name = $3, description = $4, fields = $5
      WHERE id = $1 AND user_id = $2 RETURNING *`,
    [id, userId, input.name, input.description ?? null, JSON.stringify(input.fields)],
  );
  const row = result.rows[0];
  return row ? toSchema(row) : null;
}

export async function deleteSchema(id: string, userId: string): Promise<boolean> {
  const result = await query('DELETE FROM extraction_schemas WHERE id = $1 AND user_id = $2', [id, userId]);
  return result.rowCount === 1;
}
