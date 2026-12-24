import {
  JOB_STAGE_LABELS,
  OPERATION_LABELS,
  OPERATION_STAGES,
  type Operation,
} from '@shade/shared';
import { cn } from '@/lib/cn';

/** Parse's stages in order, and what each other operation adds to them. */

const PARSE = OPERATION_STAGES.PARSE;

const DIVERGENCE = (['EXTRACT', 'SPLIT', 'CLASSIFY'] as const).map((operation: Operation) => ({
  operation,
  label: OPERATION_LABELS[operation],
  own: OPERATION_STAGES[operation].filter((stage) => !PARSE.includes(stage)),
}));

export function PipelineRail() {
  return (
    <div className="panel overflow-hidden">
      {/* ── The rail ───────────────────────────────────────────────────────── */}
      <div className="overflow-x-auto p-5 sm:p-7">
        <ol className="relative flex min-w-[46rem] items-start gap-0">
          {/* The track. Drawn behind the nodes, spanning from the first centre
              to the last, so it does not overhang either end. */}
          <span
            className="absolute left-[1.125rem] right-[1.125rem] top-[1.125rem] h-px bg-line"
            aria-hidden="true"
          />
          {/* The travelling light. Purely decorative, and the only moving thing
              in the section — which is what makes it read as progress rather
              than as decoration. */}
          <span
            className="absolute left-[1.125rem] right-[1.125rem] top-[1.125rem] h-px overflow-hidden"
            aria-hidden="true"
          >
            <span
              className="block h-px w-24 animate-sweep"
              style={{
                background:
                  'linear-gradient(90deg, transparent, var(--color-accent-bright), transparent)',
              }}
            />
          </span>

          {PARSE.map((stage, index) => (
            <li key={stage} className="relative flex flex-1 flex-col items-center">
              <span className="flex size-9 items-center justify-center rounded-full border border-line bg-canvas">
                <span
                  className={cn(
                    'font-mono text-[0.625rem] tabular-nums',
                    index === 0 ? 'text-accent-bright' : 'text-ink-faint',
                  )}
                >
                  {String(index + 1).padStart(2, '0')}
                </span>
              </span>
              <span className="mt-3 max-w-[6.5rem] text-center text-[0.6875rem] leading-tight text-ink-muted">
                {JOB_STAGE_LABELS[stage]}
              </span>
            </li>
          ))}
        </ol>
      </div>

      {/* ── Where the operations diverge ───────────────────────────────────── */}
      <div className="border-t border-line px-5 py-5 sm:px-7">
        <dl className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <div>
            <dt className="text-[0.8125rem] font-semibold text-ink">Parse</dt>
            <dd className="mt-1 text-[0.75rem] leading-relaxed text-ink-muted">
              Runs {PARSE.length} stages and writes the Markdown and JSON the others read from.
            </dd>
          </div>

          {DIVERGENCE.map(({ operation, label, own }) => (
            <div key={operation}>
              <dt className="text-[0.8125rem] font-semibold text-ink">{label}</dt>
              <dd className="mt-1 text-[0.75rem] leading-relaxed text-ink-muted">
                {own.length ? `Adds: ${own.map((stage) => JOB_STAGE_LABELS[stage].toLowerCase()).join(', ')}.` : null}
              </dd>
            </div>
          ))}
        </dl>

        <p className="mt-5 border-t border-line pt-5 text-[0.75rem] leading-relaxed text-ink-faint">
          A document is only parsed once. After that, the other operations start from the stored result, and a
          failed job names the stage it stopped at.
        </p>
      </div>
    </div>
  );
}
