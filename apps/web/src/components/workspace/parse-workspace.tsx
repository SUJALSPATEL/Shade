'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { ApiError, type Operation } from '@shade/shared';
import { LogoMark } from '@/components/brand/logo';
import { Button } from '@/components/ui/button';
import { useSession } from '@/lib/hooks/use-session';
import { INITIAL_DRAFT, buildInputs } from '@/lib/operation-inputs';
import { uploadAndProcess, type UploadProgress } from '@/lib/upload';
import { DocumentWorkspace } from './document-workspace';
import { ProcessingPanel, type ProcessingFailure } from './processing-panel';
import { UploadDropzone } from './upload-dropzone';

const OPERATION: Operation = 'PARSE';

/** Upload and read a document without an account. The address keeps the document, so a refresh does too. */
export function ParseWorkspace() {
  const { session, isAnonymous, refresh } = useSession();
  const [documentId, setDocumentId] = useState<string | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [upload, setUpload] = useState<UploadProgress | null>(null);
  const [failure, setFailure] = useState<ProcessingFailure>(null);
  const abort = useRef<AbortController | null>(null);

  useEffect(() => {
    setDocumentId(new URLSearchParams(window.location.search).get('document'));
    return () => abort.current?.abort();
  }, []);

  const open = useCallback((id: string | null) => {
    setDocumentId(id);
    window.history.replaceState(null, '', id ? `/parse?document=${encodeURIComponent(id)}` : '/parse');
  }, []);

  const reset = useCallback(() => {
    abort.current?.abort();
    setFile(null);
    setUpload(null);
    setFailure(null);
    open(null);
  }, [open]);

  const start = useCallback(
    async (next: File) => {
      const controller = new AbortController();
      abort.current = controller;
      setFile(next);
      setFailure(null);
      setUpload({ phase: 'preparing', fraction: 0 });
      try {
        const { inputs } = buildInputs(OPERATION, INITIAL_DRAFT);
        const outcome = await uploadAndProcess({
          file: next,
          operation: OPERATION,
          ...inputs,
          signal: controller.signal,
          onProgress: setUpload,
        });
        open(outcome.document.id);
        void refresh();
      } catch (cause) {
        if (controller.signal.aborted) return;
        setFailure({
          message: cause instanceof Error ? cause.message : 'The upload could not be completed.',
          retryable: !(cause instanceof ApiError) || cause.retryable,
        });
      } finally {
        if (!controller.signal.aborted) setUpload(null);
      }
    },
    [open, refresh],
  );

  const remaining = isAnonymous ? (session?.jobsRemaining ?? null) : null;

  return (
    <div className="flex min-h-dvh flex-col" style={{ '--shell-top': 'calc(3.5rem + 1px)' } as React.CSSProperties}>
      <header className="sticky top-0 z-30 border-b border-line bg-canvas">
        <div className="flex h-14 items-center gap-4 px-4 sm:px-6">
          <Link href="/" className="flex items-center gap-2 rounded-lg" aria-label="Shade home">
            <LogoMark size={20} />
            <span className="font-serif text-[0.9375rem] font-semibold tracking-[-0.02em] text-ink">Shade</span>
          </Link>
          <div className="ml-auto flex items-center gap-2">
            {isAnonymous ? (
              <>
                <Link href="/login?next=/documents">
                  <Button variant="ghost" size="sm">
                    Sign in
                  </Button>
                </Link>
                <Link href="/signup?next=/documents">
                  <Button variant="primary" size="sm">
                    {documentId ? 'Create account to keep this' : 'Create account'}
                  </Button>
                </Link>
              </>
            ) : (
              <Link href="/dashboard">
                <Button variant="secondary" size="sm">
                  Dashboard
                </Button>
              </Link>
            )}
          </div>
        </div>
      </header>

      <main className="flex min-h-0 flex-1 flex-col">
        {documentId ? (
          <DocumentWorkspace
            key={documentId}
            documentId={documentId}
            actions={() => (
              <Button variant="secondary" size="sm" onClick={reset}>
                New document
              </Button>
            )}
          />
        ) : file ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-4 px-5 py-16">
            <ProcessingPanel
              filename={file.name}
              sizeBytes={file.size}
              operation={OPERATION}
              upload={upload}
              job={null}
              failure={failure}
              onRetry={() => void start(file)}
              onCancel={reset}
            />
            {failure ? (
              <Button variant="ghost" size="sm" onClick={reset}>
                Choose another file
              </Button>
            ) : null}
          </div>
        ) : (
          <div className="mx-auto flex w-full max-w-2xl flex-1 flex-col justify-center px-5 py-16">
            <div className="text-center">
              <h1 className="font-serif text-3xl font-semibold tracking-[-0.02em] text-ink">Parse a document</h1>
              <p className="mx-auto mt-3 max-w-md text-pretty text-[0.9375rem] leading-relaxed text-ink-muted">
                Get Markdown and JSON back, with every block linked to its place on the page.
              </p>
            </div>
            <UploadDropzone className="mt-8" onFile={(next) => void start(next)} />
            <p className="mt-6 text-center text-xs text-ink-muted">
              {remaining === 0
                ? 'You have used your free documents. Create an account to process more.'
                : 'Your file is deleted once it has been processed.'}
            </p>
          </div>
        )}
      </main>
    </div>
  );
}
