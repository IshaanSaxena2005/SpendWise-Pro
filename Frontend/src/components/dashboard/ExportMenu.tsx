import { useEffect, useRef, useState } from 'react';
import { ChevronDown, Download, FileSpreadsheet } from 'lucide-react';

interface ExportMenuProps {
  /** Downloads the CSV (.csv) file. */
  onExportCSV: () => void;
  /** Downloads the Excel (.xlsx) file. */
  onExportXLSX: () => void;
  /** Trigger button classes (variant styles live with the caller). */
  triggerClassName?: string;
  /**
   * Stable `data-savi-action` hook so voice control can press the export
   * control. Pass `null` on pages that already expose an `export-csv`
   * control, so SAVI never sees two matching buttons.
   */
  saviAction?: string | null;
  disabled?: boolean;
}

/**
 * Two-option export menu: "Export CSV (.csv)" and "Export Excel (.xlsx)".
 *
 * The trigger only opens the menu — the actual download happens when one of
 * the two options is chosen, so a click can never silently pick a format.
 */
export function ExportMenu({
  onExportCSV,
  onExportXLSX,
  triggerClassName = '',
  saviAction = 'export-csv',
  disabled = false,
}: ExportMenuProps) {
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const handleMouseDown = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', handleMouseDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleMouseDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open]);

  const run = (action: () => void) => {
    setOpen(false);
    action();
  };

  const optionClass =
    'flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-xs font-semibold text-black transition-colors hover:bg-black/5 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-violet-600';

  return (
    <div ref={containerRef} className="relative inline-block">
      <button
        type="button"
        onClick={() => setOpen((wasOpen) => !wasOpen)}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label="Export"
        disabled={disabled}
        {...(saviAction ? { 'data-savi-action': saviAction } : {})}
        {...(saviAction ? { 'data-savi-menu-trigger': 'export' } : {})}
        className={`group inline-flex items-center gap-1.5 ${triggerClassName}`}
      >
        <Download className="w-4 h-4 transition-transform group-hover:-translate-y-0.5" />
        Export
        <ChevronDown
          className={`w-3.5 h-3.5 transition-transform ${open ? 'rotate-180' : ''}`}
          aria-hidden="true"
        />
      </button>

      {open && (
        <div
          role="menu"
          aria-label="Export options"
          className="absolute right-0 z-50 mt-2 w-56 rounded-xl border border-black/10 bg-white p-1.5 shadow-lg"
        >
          <button
            type="button"
            role="menuitem"
            data-export-option="csv"
            onClick={() => run(onExportCSV)}
            className={optionClass}
          >
            <Download className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
            Export CSV (.csv)
          </button>
          <button
            type="button"
            role="menuitem"
            data-export-option="xlsx"
            onClick={() => run(onExportXLSX)}
            className={optionClass}
          >
            <FileSpreadsheet className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
            Export Excel (.xlsx)
          </button>
        </div>
      )}
    </div>
  );
}
