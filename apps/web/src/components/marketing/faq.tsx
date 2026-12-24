import { cn } from '@/lib/cn';

/**
 * FAQ.
 *
 * Built on `<details>` rather than on a client component holding an `openIndex`.
 * The native element already has the behaviour — keyboard operation, the
 * expanded state exposed to assistive technology, in-page find opening a closed
 * answer — and reproducing it in React would be more code that is worse at the
 * job. It also means this section costs no JavaScript at all, which on the page
 * a stranger lands on is worth having.
 *
 * `name` groups them, so opening one closes the others. That is the behaviour
 * an accordion is expected to have, and it is now one attribute.
 */

const QUESTIONS = [
  {
    q: 'How is this different from OCR plus an LLM?',
    a: 'OCR gives you text without the layout, and a model asked to rebuild the layout is guessing. Shade keeps the position of every block, works out what each one is, and builds the Markdown and JSON from that. Everything in the output leads back to a place on a page, so you can check it.',
  },
  {
    q: 'What happens to the PDF I upload?',
    a: 'It is deleted as soon as it has been processed. If processing fails it is kept for an hour so you can retry, and an upload you never process is deleted after a day. What stays is the result: Markdown, JSON, the figures and an image of each page. Deleting the document removes those too.',
  },
  {
    q: 'Which formats can it read?',
    a: 'PDF, up to 50 MB. Text in the file is read directly, and scanned pages go through OCR, which works best on clean printed text in Latin scripts. Password-protected files, handwriting, and Word or Excel files are not supported yet.',
  },
  {
    q: 'What does the Markdown actually preserve?',
    a: 'Structure that carries meaning: headings and their hierarchy, paragraphs, lists, tables with their alignment, captions, links, and figure references. Page boundaries survive as markers so a passage can still be cited by page. What it deliberately drops is layout noise — column gutters, ruling lines, running headers — because that is the part a model has to spend attention ignoring.',
  },
  {
    q: 'Do I need an account?',
    a: 'Not for your first document. An account lets you process more, organise documents into projects, save extraction schemas and create API keys. The document you started with moves into it.',
  },
  {
    q: 'Where does processing actually run?',
    a: 'In a worker that is separate from the API. The API handles accounts, ownership and jobs, and never opens a document. The worker reads documents and has no access to the database.',
  },
] as const;

export function Faq({ className }: { className?: string }) {
  return (
    <div className={cn('divide-y divide-line overflow-hidden rounded-[var(--radius-panel)] border border-line bg-surface/40', className)}>
      {QUESTIONS.map((item, index) => (
        <details key={item.q} name="shade-faq" className="group" open={index === 0}>
          <summary
            className={cn(
              'flex cursor-pointer list-none items-center gap-4 px-5 py-4 sm:px-6',
              'transition-colors duration-150 hover:bg-raised/60',
              // Safari renders its own disclosure triangle; this hides it so the
              // custom indicator below is the only one drawn.
              '[&::-webkit-details-marker]:hidden',
            )}
          >
            <span className="flex-1 text-[0.9375rem] font-medium text-ink">{item.q}</span>

            <span
              className="relative flex size-5 shrink-0 items-center justify-center text-ink-faint transition-colors group-open:text-accent-bright"
              aria-hidden="true"
            >
              {/* One horizontal rule, plus a vertical one that rotates flat when
                  open — so the indicator is a plus becoming a minus rather than
                  two different glyphs swapping. */}
              <span className="absolute h-px w-3 bg-current" />
              <span className="absolute h-3 w-px bg-current transition-transform duration-200 group-open:rotate-90 group-open:opacity-0" />
            </span>
          </summary>

          <div className="px-5 pb-5 sm:px-6">
            <p className="max-w-3xl text-pretty text-[0.875rem] leading-relaxed text-ink-muted">
              {item.a}
            </p>
          </div>
        </details>
      ))}
    </div>
  );
}
