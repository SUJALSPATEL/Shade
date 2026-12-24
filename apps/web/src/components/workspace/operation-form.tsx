'use client';

import type { Operation } from '@shade/shared';
import { Field, Textarea } from '@/components/ui/input';
import type { OperationDraft } from '@/lib/operation-inputs';
import { ClassEditor } from './class-editor';
import { SchemaEditor } from './schema-editor';

/** The settings of whichever operation is about to run. */
export function OperationForm({
  operation,
  draft,
  onChange,
  disabled,
}: {
  operation: Operation;
  draft: OperationDraft;
  onChange: (patch: Partial<OperationDraft>) => void;
  disabled?: boolean;
}) {
  switch (operation) {
    case 'PARSE':
      return (
        <div className="space-y-1">
          <Toggle
            label="Save figures"
            hint="Images in the document become separate files the Markdown links to."
            checked={draft.extractImages}
            disabled={disabled}
            onChange={(extractImages) => onChange({ extractImages })}
          />
          <Toggle
            label="Keep running headers and footers"
            hint="Left out of the Markdown by default. The JSON always has them."
            checked={draft.keepFurniture}
            disabled={disabled}
            onChange={(keepFurniture) => onChange({ keepFurniture })}
          />
        </div>
      );
    case 'EXTRACT':
      return <SchemaEditor name={draft.schemaName} fields={draft.fields} onChange={onChange} disabled={disabled} />;
    case 'SPLIT':
      return (
        <Field label="What are you looking for?" hint="You get the matching passages, best first, with their pages.">
          {({ invalid, ...props }) => (
            <Textarea
              {...props}
              invalid={invalid}
              rows={2}
              value={draft.query}
              disabled={disabled}
              maxLength={500}
              placeholder="termination and notice period"
              onChange={(event) => onChange({ query: event.target.value })}
            />
          )}
        </Field>
      );
    case 'CLASSIFY':
      return <ClassEditor classes={draft.classes} onChange={(classes) => onChange({ classes })} disabled={disabled} />;
  }
}

function Toggle({
  label,
  hint,
  checked,
  disabled,
  onChange,
}: {
  label: string;
  hint: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label className="flex cursor-pointer items-start gap-3 py-1.5">
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
        className="mt-0.5 size-4 shrink-0 accent-[var(--color-accent)]"
      />
      <span>
        <span className="block text-[0.8125rem] font-medium text-ink">{label}</span>
        <span className="block text-xs leading-relaxed text-ink-muted">{hint}</span>
      </span>
    </label>
  );
}
