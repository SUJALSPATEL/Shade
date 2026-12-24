'use client';

import type { ClassDefinition } from '@shade/shared';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';

/** Edits the classes a document can be sorted into. */
export function ClassEditor({
  classes,
  onChange,
  disabled,
}: {
  classes: ClassDefinition[];
  onChange: (classes: ClassDefinition[]) => void;
  disabled?: boolean;
}) {
  const update = (index: number, patch: Partial<ClassDefinition>) =>
    onChange(classes.map((entry, i) => (i === index ? { ...entry, ...patch } : entry)));

  return (
    <div role="group" aria-label="Classes">
      <ul className="space-y-2">
        {classes.map((entry, index) => (
          <li key={index} className="flex flex-wrap items-center gap-2">
            <Input
              value={entry.name}
              disabled={disabled}
              placeholder="invoice"
              aria-label={`Name of class ${index + 1}`}
              maxLength={80}
              className="w-36 shrink-0"
              onChange={(event) => update(index, { name: event.target.value })}
            />
            <Input
              value={entry.description ?? ''}
              disabled={disabled}
              placeholder="What belongs here (optional)"
              aria-label={`Description of class ${index + 1}`}
              maxLength={500}
              className="min-w-40 flex-1"
              onChange={(event) => update(index, { description: event.target.value })}
            />
            <Button
              variant="ghost"
              size="sm"
              aria-label={`Remove ${entry.name || `class ${index + 1}`}`}
              disabled={disabled || classes.length <= 2}
              onClick={() => onChange(classes.filter((_, i) => i !== index))}
              className="px-2 hover:text-danger"
            >
              <svg className="size-3.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
                <path d="m4 4 8 8M12 4l-8 8" />
              </svg>
            </Button>
          </li>
        ))}
      </ul>
      <Button
        variant="ghost"
        size="sm"
        className="mt-2"
        disabled={disabled}
        onClick={() => onChange([...classes, { name: '', description: '' }])}
      >
        Add class
      </Button>
    </div>
  );
}
