import React, { useState } from 'react';

interface FlippedVirtualKeyboardProps {
  onKey: (char: string) => void;
  onBackspace: () => void;
  onClear: () => void;
  onSend: () => void;
  onClose: () => void;
  canSend: boolean;
}

const LETTER_ROWS = [
  ['q', 'w', 'e', 'r', 't', 'y', 'u', 'i', 'o', 'p'],
  ['a', 's', 'd', 'f', 'g', 'h', 'j', 'k', 'l'],
  ['z', 'x', 'c', 'v', 'b', 'n', 'm'],
];

const SYMBOL_ROWS = [
  ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0'],
  ['@', '#', '$', '%', '&', '-', '+', '(', ')'],
  ['!', '"', "'", ':', ';', '/', '_'],
];

export const FlippedVirtualKeyboard: React.FC<FlippedVirtualKeyboardProps> = ({
  onKey,
  onBackspace,
  onClear,
  onSend,
  onClose,
  canSend,
}) => {
  const [shift, setShift] = useState<'off' | 'once' | 'caps'>('once');
  const [symbols, setSymbols] = useState(false);

  const handleChar = (raw: string) => {
    const out = !symbols && shift !== 'off' ? raw.toUpperCase() : raw;
    onKey(out);
    if (!symbols && shift === 'once') {
      setShift('off');
    }
  };

  const handleSpace = () => {
    onKey(' ');
  };

  const rows = symbols ? SYMBOL_ROWS : LETTER_ROWS;

  return (
    <div className="mt-2 select-none rounded-2xl border border-indigo-500/30 bg-[#0b0e19]/98 p-2 shadow-2xl space-y-1.5 touch-manipulation">
      {/* Top micro-bar */}
      <div className="flex items-center justify-between px-1 pb-0.5 text-[10px] text-slate-400">
        <span className="font-mono text-indigo-300">⌨️ 180° Keyboard</span>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onPointerDown={(e) => {
              e.preventDefault();
              onClear();
              setShift('once');
            }}
            className="rounded bg-white/10 px-2 py-0.5 font-semibold text-slate-300 active:scale-95"
          >
            Clear
          </button>
          <button
            type="button"
            onPointerDown={(e) => {
              e.preventDefault();
              onClose();
            }}
            className="rounded bg-white/10 px-2 py-0.5 font-semibold text-slate-200 active:scale-95"
          >
            ⌄ Hide
          </button>
        </div>
      </div>

      {/* Row 1 */}
      <div className="grid grid-cols-10 gap-1">
        {rows[0].map((k) => {
          const display = !symbols && shift !== 'off' ? k.toUpperCase() : k;
          return (
            <button
              key={k}
              type="button"
              onPointerDown={(e) => {
                e.preventDefault();
                handleChar(k);
              }}
              className="flex h-10 items-center justify-center rounded-lg bg-[#171c2e] text-sm font-semibold text-slate-100 active:bg-indigo-600 active:scale-95"
            >
              {display}
            </button>
          );
        })}
      </div>

      {/* Row 2 */}
      <div className="mx-3 grid grid-cols-9 gap-1">
        {rows[1].map((k) => {
          const display = !symbols && shift !== 'off' ? k.toUpperCase() : k;
          return (
            <button
              key={k}
              type="button"
              onPointerDown={(e) => {
                e.preventDefault();
                handleChar(k);
              }}
              className="flex h-10 items-center justify-center rounded-lg bg-[#171c2e] text-sm font-semibold text-slate-100 active:bg-indigo-600 active:scale-95"
            >
              {display}
            </button>
          );
        })}
      </div>

      {/* Row 3 */}
      <div className="flex items-center gap-1">
        {!symbols ? (
          <button
            type="button"
            onPointerDown={(e) => {
              e.preventDefault();
              setShift((s) => (s === 'off' ? 'once' : s === 'once' ? 'caps' : 'off'));
            }}
            className={`flex h-10 w-12 shrink-0 items-center justify-center rounded-lg text-xs font-bold active:scale-95 ${
              shift === 'caps'
                ? 'bg-indigo-600 text-white'
                : shift === 'once'
                ? 'bg-indigo-500/35 text-indigo-200 border border-indigo-400/50'
                : 'bg-[#1e2438] text-slate-300'
            }`}
          >
            {shift === 'caps' ? '⇪' : '⇧'}
          </button>
        ) : (
          <button
            type="button"
            onPointerDown={(e) => {
              e.preventDefault();
              setSymbols(false);
            }}
            className="flex h-10 w-12 shrink-0 items-center justify-center rounded-lg bg-[#1e2438] text-xs font-bold text-slate-200 active:scale-95"
          >
            ABC
          </button>
        )}

        <div className="grid flex-1 grid-cols-7 gap-1">
          {rows[2].map((k) => {
            const display = !symbols && shift !== 'off' ? k.toUpperCase() : k;
            return (
              <button
                key={k}
                type="button"
                onPointerDown={(e) => {
                  e.preventDefault();
                  handleChar(k);
                }}
                className="flex h-10 items-center justify-center rounded-lg bg-[#171c2e] text-sm font-semibold text-slate-100 active:bg-indigo-600 active:scale-95"
              >
                {display}
              </button>
            );
          })}
        </div>

        <button
          type="button"
          onPointerDown={(e) => {
            e.preventDefault();
            onBackspace();
          }}
          className="flex h-10 w-12 shrink-0 items-center justify-center rounded-lg bg-[#252b42] text-sm font-bold text-slate-200 active:bg-red-500/50 active:scale-95"
        >
          ⌫
        </button>
      </div>

      {/* Row 4 */}
      <div className="flex items-center gap-1">
        <button
          type="button"
          onPointerDown={(e) => {
            e.preventDefault();
            setSymbols((v) => !v);
          }}
          className="flex h-10 w-12 shrink-0 items-center justify-center rounded-lg bg-[#1e2438] text-xs font-bold text-slate-200 active:scale-95"
        >
          {symbols ? 'ABC' : '123'}
        </button>
        <button
          type="button"
          onPointerDown={(e) => {
            e.preventDefault();
            onKey(',');
          }}
          className="flex h-10 w-9 shrink-0 items-center justify-center rounded-lg bg-[#171c2e] text-sm font-bold text-slate-200 active:bg-indigo-600 active:scale-95"
        >
          ,
        </button>
        <button
          type="button"
          onPointerDown={(e) => {
            e.preventDefault();
            handleSpace();
          }}
          className="flex h-10 flex-1 items-center justify-center rounded-lg bg-[#171c2e] text-xs font-semibold text-slate-400 active:bg-indigo-600 active:text-white active:scale-[0.98]"
        >
          space
        </button>
        <button
          type="button"
          onPointerDown={(e) => {
            e.preventDefault();
            onKey('?');
          }}
          className="flex h-10 w-9 shrink-0 items-center justify-center rounded-lg bg-[#171c2e] text-sm font-bold text-slate-200 active:bg-indigo-600 active:scale-95"
        >
          ?
        </button>
        <button
          type="button"
          onPointerDown={(e) => {
            e.preventDefault();
            onKey('.');
          }}
          className="flex h-10 w-9 shrink-0 items-center justify-center rounded-lg bg-[#171c2e] text-sm font-bold text-slate-200 active:bg-indigo-600 active:scale-95"
        >
          .
        </button>
        <button
          type="button"
          onPointerDown={(e) => {
            e.preventDefault();
            if (canSend) onSend();
          }}
          disabled={!canSend}
          className="flex h-10 px-3 shrink-0 items-center justify-center rounded-lg bg-gradient-to-tr from-indigo-500 to-purple-600 text-xs font-bold text-white disabled:opacity-40 active:scale-95"
        >
          ↑ Send
        </button>
      </div>
    </div>
  );
};
