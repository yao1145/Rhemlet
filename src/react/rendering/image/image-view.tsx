import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import { decodeBase64 } from '../../../contracts/base64';
import { useLocalize } from '../../localization';

/** Decode large inline images near the viewport and keep each object URL until unmount. */
export function InlineImagePreview(props: Parameters<typeof ZoomableImage>[0]) {
  const { src } = props;
  const placeholder = useRef<HTMLSpanElement>(null);
  const [ready, setReady] = useState<{ source: string; url: string }>();
  useEffect(() => {
    let url: string | undefined;
    let disposed = false;
    const load = () => {
      if (disposed || url) return;
      try {
        const bytes = decodeBase64(src.slice(src.indexOf(',') + 1));
        url = URL.createObjectURL(new Blob([bytes], { type: src.slice(5, src.indexOf(';')) }));
      } catch { /* Fall back to validated data URL. */ }
      setReady({ source: src, url: url ?? src });
    };
    let observer: IntersectionObserver | undefined;
    if (placeholder.current && typeof IntersectionObserver !== 'undefined') {
      setReady(undefined);
      observer = new IntersectionObserver(entries => {
        if (entries.some(e => e.isIntersecting)) { observer?.disconnect(); load(); }
      }, { rootMargin: '400px' });
      observer.observe(placeholder.current);
    } else {
      load();
    }
    return () => { disposed = true; observer?.disconnect(); if (url) URL.revokeObjectURL(url); };
  }, [src]);
  return ready?.source === src ? <ZoomableImage {...props} src={ready.url} /> : <span ref={placeholder}>{props.alt}</span>;
}

/** Markdown image that opens its source in a native modal dialog in interactive mode. */
export function ZoomableImage({ src, alt, title, mode, rootRef, imageProps }: {
  src: string;
  alt: string;
  title?: string;
  mode: 'interactive' | 'static';
  rootRef: RefObject<HTMLElement | null>;
  imageProps?: Record<string, string | number | undefined>;
}) {
  const t = useLocalize();
  const imageRef = useRef<HTMLImageElement | null>(null);
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const openRef = useRef(false);
  const srcRef = useRef(src);
  const [zoomable, setZoomable] = useState(false);
  const [open, setOpen] = useState(false);
  const [portalTarget, setPortalTarget] = useState<HTMLElement | null>(null);
  const [openedSrc, setOpenedSrc] = useState<string | null>(null);

  const finishClose = useCallback(() => {
    if (!openRef.current) return;
    openRef.current = false;
    setOpen(false);
    const image = imageRef.current;
    if (!image?.isConnected) return;
    try { image.focus({ preventScroll: true }); } catch { image.focus(); }
  }, []);

  const closePreview = useCallback(() => {
    if (dialogRef.current?.open) {
      try { dialogRef.current.close(); } catch { /* Detached dialog. */ }
    }
    finishClose();
  }, [finishClose]);

  const openPreview = useCallback(() => {
    if (!rootRef.current || openRef.current) return;
    setOpenedSrc(src);
    setPortalTarget(rootRef.current);
    openRef.current = true;
    setOpen(true);
  }, [rootRef, src]);

  useEffect(() => {
    if (mode !== 'interactive') { setZoomable(false); closePreview(); return; }
    setZoomable(imageRef.current !== null && imageRef.current.closest('a') === null);
  }, [mode, src, closePreview]);

  useEffect(() => {
    if (srcRef.current === src) return;
    srcRef.current = src;
    if (openRef.current) closePreview();
  }, [src, closePreview]);

  useEffect(() => {
    if (!open) return;
    const dialog = dialogRef.current;
    if (!dialog || dialog.open) return;
    try {
      if (typeof dialog.showModal === 'function') dialog.showModal();
      else finishClose();
    } catch { finishClose(); }
  }, [open, finishClose]);

  const triggerProps = zoomable ? {
    role: 'button' as const,
    tabIndex: 0,
    'aria-haspopup': 'dialog' as const,
    'aria-label': alt ? undefined : t('View image', '查看图片'),
    'data-zoomable': 'true',
    onClick: (event: ReactMouseEvent<HTMLImageElement>) => {
      if (!event.defaultPrevented && event.button === 0 && !event.metaKey && !event.ctrlKey
        && !event.shiftKey && !event.altKey && !event.currentTarget.closest('a')) openPreview();
    },
    onKeyDown: (event: ReactKeyboardEvent<HTMLImageElement>) => {
      if ((event.key === 'Enter' || event.key === ' ' || event.key === 'Spacebar') && !event.currentTarget.closest('a')) {
        event.preventDefault();
        openPreview();
      }
    },
  } : {};

  const captionLabel = alt || title;
  const previewLabel = captionLabel
    ? t(`Image preview: ${captionLabel}`, `图片预览：${captionLabel}`)
    : t('Image preview', '图片预览');
  const distinctTitle = title && title !== alt ? title : undefined;

  return (
    <>
      <img
        ref={imageRef} className="md-image" {...imageProps} src={src} alt={alt} title={title}
        loading="lazy" decoding={src.startsWith('data:image/') ? 'async' : undefined}
        referrerPolicy="no-referrer" {...triggerProps}
      />
      {open && portalTarget && openedSrc === src && createPortal(
        <dialog
          ref={dialogRef} className="md-image-zoom" aria-label={previewLabel} onClose={finishClose}
          onKeyDown={(event) => {
            if (event.key !== 'Tab') return;
            event.preventDefault();
            event.currentTarget.querySelector<HTMLButtonElement>('button')?.focus();
          }}
          onCancel={(event) => { event.preventDefault(); closePreview(); }}
          onClick={(event) => { if (event.target === event.currentTarget) closePreview(); }}
        >
          <button
            type="button" className="md-image-zoom-close" data-rmd-appearance="custom"
            aria-label={t('Close image preview', '关闭图片预览')} onClick={closePreview}
          >
            <span aria-hidden="true">×</span>
          </button>
          <figure className="md-image-zoom-figure">
            <img className="md-image-zoom-full" src={src} alt={alt} title={title} referrerPolicy="no-referrer" />
            {captionLabel && (
              <figcaption className="md-image-zoom-caption">
                {alt && <span>{alt}</span>}
                {distinctTitle && <span className="md-image-zoom-title">{distinctTitle}</span>}
              </figcaption>
            )}
          </figure>
        </dialog>,
        portalTarget,
      )}
    </>
  );
}
