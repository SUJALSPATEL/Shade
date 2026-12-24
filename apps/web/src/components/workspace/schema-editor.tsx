'use client';

import { useState } from 'react';
import {
  ApiError,
  JsonSchemaError,
  SCHEMA_FIELD_TYPES,
  fieldsFromJsonSchema,
  type SchemaField,
  type SchemaFieldType,
} from '@shade/shared';
import { Button } from '@/components/ui/button';
import { Field, Input, Select, Textarea } from '@/components/ui/input';
import { cn } from '@/lib/cn';
import { schemas as schemasApi } from '@/lib/endpoints';
import { useResource } from '@/lib/hooks/use-resource';
import { useSession } from '@/lib/hooks/use-session';
import { EMPTY_FIELD, cleanFields } from '@/lib/operation-inputs';

const TYPE_LABELS: Record<SchemaFieldType, string> = {
  string: 'Text',
  number: 'Number',
  integer: 'Whole number',
  boolean: 'Yes / no',
  date: 'Date',
  enum: 'One of…',
  object: 'Group',
  'array<string>': 'List of text',
  'array<number>': 'List of numbers',
  'array<object>': 'List of groups',
};

const MAX_DEPTH = 5;
const hasChildren = (type: SchemaFieldType) => type === 'object' || type === 'array<object>';

/** Edits the fields to extract, by hand, from JSON Schema, or from a saved schema. */
export function SchemaEditor({
  name,
  fields,
  onChange,
  disabled,
}: {
  name: string;
  fields: SchemaField[];
  onChange: (next: { schemaName: string; fields: SchemaField[] }) => void;
  disabled?: boolean;
}) {
  const { isAuthenticated } = useSession();
  const [importing, setImporting] = useState(false);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-3">
        <Field label="Schema name" className="min-w-40 flex-1">
          {({ invalid, ...props }) => (
            <Input
              {...props}
              invalid={invalid}
              value={name}
              disabled={disabled}
              maxLength={120}
              onChange={(event) => onChange({ schemaName: event.target.value, fields })}
            />
          )}
        </Field>
        <Button variant="secondary" disabled={disabled} onClick={() => setImporting(!importing)} aria-expanded={importing}>
          {importing ? 'Edit fields' : 'Paste JSON Schema'}
        </Button>
      </div>

      {importing ? (
        <JsonSchemaImport
          onImport={(title, imported) => {
            onChange({ schemaName: title ?? name, fields: imported });
            setImporting(false);
          }}
        />
      ) : (
        <FieldRows
          fields={fields}
          depth={1}
          label="Fields"
          disabled={disabled}
          onChange={(next) => onChange({ schemaName: name, fields: next })}
        />
      )}

      {isAuthenticated ? <SavedSchemas name={name} fields={fields} onChange={onChange} disabled={disabled} /> : null}
    </div>
  );
}

function FieldRows({
  fields,
  depth,
  label,
  disabled,
  onChange,
}: {
  fields: SchemaField[];
  depth: number;
  label: string;
  disabled?: boolean;
  onChange: (fields: SchemaField[]) => void;
}) {
  const update = (index: number, patch: Partial<SchemaField>) =>
    onChange(fields.map((field, i) => (i === index ? { ...field, ...patch } : field)));

  return (
    <div role="group" aria-label={label} className={cn(depth > 1 && 'ml-2 border-l border-line-strong pl-3')}>
      <ul className="space-y-2.5">
        {fields.map((field, index) => (
          <li key={index}>
            <FieldRow
              field={field}
              position={index + 1}
              depth={depth}
              disabled={disabled}
              onChange={(patch) => update(index, patch)}
              onRemove={fields.length > 1 ? () => onChange(fields.filter((_, i) => i !== index)) : undefined}
            />
          </li>
        ))}
      </ul>
      <Button
        variant="ghost"
        size="sm"
        className="mt-2"
        disabled={disabled}
        onClick={() => onChange([...fields, EMPTY_FIELD])}
      >
        Add field
      </Button>
    </div>
  );
}

function FieldRow({
  field,
  position,
  depth,
  disabled,
  onChange,
  onRemove,
}: {
  field: SchemaField;
  position: number;
  depth: number;
  disabled?: boolean;
  onChange: (patch: Partial<SchemaField>) => void;
  onRemove?: () => void;
}) {
  const label = field.name || `field ${position}`;
  const types = depth < MAX_DEPTH ? SCHEMA_FIELD_TYPES : SCHEMA_FIELD_TYPES.filter((type) => !hasChildren(type));

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <Input
          value={field.name}
          disabled={disabled}
          placeholder="total_amount"
          aria-label={`Name of field ${position}`}
          maxLength={64}
          className="min-w-32 flex-1 font-mono text-[0.8125rem]"
          onChange={(event) => onChange({ name: event.target.value })}
        />
        <div className="w-36 shrink-0">
          <Select
            value={field.type}
            disabled={disabled}
            aria-label={`Type of ${label}`}
            className="text-[0.8125rem]"
            onChange={(event) => {
              const type = event.target.value as SchemaFieldType;
              onChange({ type, ...(hasChildren(type) && !field.fields?.length ? { fields: [EMPTY_FIELD] } : {}) });
            }}
          >
            {types.map((type) => (
              <option key={type} value={type}>
                {TYPE_LABELS[type]}
              </option>
            ))}
          </Select>
        </div>
        <label className="flex cursor-pointer items-center gap-1.5 text-xs text-ink-muted">
          <input
            type="checkbox"
            checked={Boolean(field.required)}
            disabled={disabled}
            onChange={(event) => onChange({ required: event.target.checked })}
            className="size-3.5 accent-[var(--color-accent)]"
          />
          Required
        </label>
        <Button
          variant="ghost"
          size="sm"
          aria-label={`Remove ${label}`}
          disabled={disabled || !onRemove}
          onClick={onRemove}
          className="px-2 hover:text-danger"
        >
          <svg className="size-3.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
            <path d="m4 4 8 8M12 4l-8 8" />
          </svg>
        </Button>
      </div>
      <Input
        value={field.description ?? ''}
        disabled={disabled}
        placeholder="What it is, or where to find it (optional)"
        aria-label={`Description of ${label}`}
        maxLength={500}
        className="h-8 text-xs"
        onChange={(event) => onChange({ description: event.target.value })}
      />
      {field.type === 'enum' ? (
        <EnumOptions label={label} options={field.options ?? []} disabled={disabled} onChange={(options) => onChange({ options })} />
      ) : null}
      {hasChildren(field.type) ? (
        <FieldRows
          fields={field.fields ?? []}
          depth={depth + 1}
          label={`Fields inside ${label}`}
          disabled={disabled}
          onChange={(fields) => onChange({ fields })}
        />
      ) : null}
    </div>
  );
}

function EnumOptions({
  label,
  options,
  disabled,
  onChange,
}: {
  label: string;
  options: string[];
  disabled?: boolean;
  onChange: (options: string[]) => void;
}) {
  // The text is kept as typed, so a trailing comma does not vanish mid-word.
  const [text, setText] = useState(options.join(', '));
  return (
    <Input
      value={text}
      disabled={disabled}
      placeholder="paid, unpaid, overdue"
      aria-label={`Allowed values of ${label}, separated by commas`}
      className="h-8 text-xs"
      onChange={(event) => {
        setText(event.target.value);
        onChange(event.target.value.split(',').map((option) => option.trim()).filter(Boolean));
      }}
    />
  );
}

function JsonSchemaImport({ onImport }: { onImport: (title: string | null, fields: SchemaField[]) => void }) {
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);

  const convert = () => {
    try {
      const schema = JSON.parse(text) as { title?: unknown };
      onImport(typeof schema.title === 'string' ? schema.title.slice(0, 120) : null, fieldsFromJsonSchema(schema));
    } catch (cause) {
      setError(cause instanceof JsonSchemaError ? cause.message : 'This is not valid JSON.');
    }
  };

  return (
    <Field label="JSON Schema" hint="For example the output of Pydantic's model_json_schema() or z.toJSONSchema()." error={error}>
      {({ invalid, ...props }) => (
        <>
          <Textarea
            {...props}
            invalid={invalid}
            rows={9}
            value={text}
            spellCheck={false}
            className="font-mono text-xs"
            placeholder={'{\n  "type": "object",\n  "properties": {\n    "total": { "type": "number" }\n  }\n}'}
            onChange={(event) => setText(event.target.value)}
          />
          <Button variant="secondary" size="sm" disabled={!text.trim()} onClick={convert}>
            Use this schema
          </Button>
        </>
      )}
    </Field>
  );
}

function SavedSchemas({
  name,
  fields,
  onChange,
  disabled,
}: {
  name: string;
  fields: SchemaField[];
  onChange: (next: { schemaName: string; fields: SchemaField[] }) => void;
  disabled?: boolean;
}) {
  const saved = useResource('schemas', () => schemasApi.list());
  const [message, setMessage] = useState<{ text: string; failed: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const list = saved.data?.data ?? [];
  const existing = list.find((schema) => schema.name === name.trim());

  const save = async () => {
    setBusy(true);
    setMessage(null);
    try {
      const input = { name: name.trim(), fields: cleanFields(fields) };
      await (existing ? schemasApi.update(existing.id, input) : schemasApi.create(input));
      setMessage({ text: existing ? 'Schema updated.' : 'Schema saved.', failed: false });
      saved.reload();
    } catch (cause) {
      setMessage({ text: cause instanceof ApiError ? cause.message : 'The schema was not saved.', failed: true });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-wrap items-center gap-2 border-t border-line pt-3">
      {list.length > 0 ? (
        <div className="w-48">
          <Select
            aria-label="Load a saved schema"
            value=""
            disabled={disabled}
            className="h-8 text-[0.8125rem]"
            onChange={(event) => {
              const schema = list.find((candidate) => candidate.id === event.target.value);
              if (schema) onChange({ schemaName: schema.name, fields: schema.fields });
            }}
          >
            <option value="">Load saved schema…</option>
            {list.map((schema) => (
              <option key={schema.id} value={schema.id}>
                {schema.name}
              </option>
            ))}
          </Select>
        </div>
      ) : null}
      <Button variant="ghost" size="sm" loading={busy} disabled={disabled || !name.trim()} onClick={() => void save()}>
        {existing ? 'Update saved schema' : 'Save schema'}
      </Button>
      <p role="status" className={cn('text-xs', message?.failed ? 'text-danger' : 'text-ink-muted')}>
        {message?.text}
      </p>
    </div>
  );
}
