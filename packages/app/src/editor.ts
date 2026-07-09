/*
 * Editor host: CodeMirror 6 with Verilog highlighting and inline diagnostics,
 * falling back to a plain textarea when CM can't run (headless test DOM).
 */
import { EditorView, keymap, lineNumbers } from '@codemirror/view';
import { EditorState } from '@codemirror/state';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { StreamLanguage, syntaxHighlighting, defaultHighlightStyle } from '@codemirror/language';
import { verilog } from '@codemirror/legacy-modes/mode/verilog';
import { setDiagnostics, lintGutter, type Diagnostic } from '@codemirror/lint';

export interface SourceDiagnostic {
  line: number; // 1-based
  column: number; // 1-based
  endLine?: number;
  endColumn?: number;
  message: string;
}

export interface EditorHost {
  getValue(): string;
  setValue(v: string): void;
  onChange(cb: () => void): void;
  setDiagnostics(diags: SourceDiagnostic[]): void;
  focusLine(line: number, column: number): void;
}

const theme = EditorView.theme(
  {
    '&': { backgroundColor: 'transparent', height: '100%', fontSize: '13px' },
    '.cm-content': { fontFamily: 'var(--mono)', caretColor: '#cfd8e3' },
    '.cm-gutters': { backgroundColor: 'transparent', color: '#3a4658', border: 'none' },
    '.cm-activeLine': { backgroundColor: 'rgba(134,174,255,0.05)' },
    '.cm-activeLineGutter': { backgroundColor: 'transparent', color: '#68788c' },
    '&.cm-focused': { outline: 'none' },
    '.cm-cursor': { borderLeftColor: '#cfd8e3' },
    '.cm-selectionBackground, &.cm-focused .cm-selectionBackground': {
      backgroundColor: 'rgba(134,174,255,0.18) !important',
    },
  },
  { dark: true },
);

function lineColToPos(doc: string, line: number, column: number): number {
  let pos = 0;
  const lines = doc.split('\n');
  for (let i = 0; i < line - 1 && i < lines.length; i++) pos += lines[i].length + 1;
  return Math.min(doc.length, pos + Math.max(0, column - 1));
}

function createCodeMirror(container: HTMLElement, initial: string, onRun: () => void): EditorHost {
  const changeCbs: (() => void)[] = [];
  const view = new EditorView({
    parent: container,
    state: EditorState.create({
      doc: initial,
      extensions: [
        lineNumbers(),
        history(),
        theme,
        syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
        StreamLanguage.define(verilog),
        lintGutter(),
        keymap.of([
          { key: 'Mod-Enter', run: () => (onRun(), true) },
          { key: 'Ctrl-Enter', run: () => (onRun(), true) },
          indentWithTab,
          ...defaultKeymap,
          ...historyKeymap,
        ]),
        EditorView.updateListener.of((u) => {
          if (u.docChanged) changeCbs.forEach((cb) => cb());
        }),
      ],
    }),
  });
  return {
    getValue: () => view.state.doc.toString(),
    setValue: (v) => view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: v } }),
    onChange: (cb) => changeCbs.push(cb),
    setDiagnostics: (diags) => {
      const doc = view.state.doc.toString();
      const cmDiags: Diagnostic[] = diags.map((d) => {
        const from = lineColToPos(doc, d.line, d.column);
        const to = d.endLine
          ? lineColToPos(doc, d.endLine, d.endColumn ?? d.column + 1)
          : Math.min(doc.length, from + 1);
        return { from, to: Math.max(to, from + 1), severity: 'error', message: d.message };
      });
      view.dispatch(setDiagnostics(view.state, cmDiags));
    },
    focusLine: (line, column) => {
      const pos = lineColToPos(view.state.doc.toString(), line, column);
      view.dispatch({ selection: { anchor: pos }, scrollIntoView: true });
      view.focus();
    },
  };
}

function createTextarea(container: HTMLElement, initial: string, onRun: () => void): EditorHost {
  const ta = document.createElement('textarea');
  ta.id = 'src';
  ta.spellcheck = false;
  ta.setAttribute('aria-label', 'Verilog source');
  ta.value = initial;
  container.appendChild(ta);
  const changeCbs: (() => void)[] = [];
  ta.addEventListener('input', () => changeCbs.forEach((cb) => cb()));
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Tab') {
      e.preventDefault();
      const s = ta.selectionStart,
        en = ta.selectionEnd;
      ta.value = ta.value.slice(0, s) + '  ' + ta.value.slice(en);
      ta.selectionStart = ta.selectionEnd = s + 2;
    }
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      onRun();
    }
  });
  return {
    getValue: () => ta.value,
    setValue: (v) => {
      ta.value = v;
    },
    onChange: (cb) => changeCbs.push(cb),
    setDiagnostics: () => {},
    focusLine: () => ta.focus(),
  };
}

export function createEditor(
  container: HTMLElement,
  initial: string,
  onRun: () => void,
): EditorHost {
  const headless = typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent);
  if (!headless) {
    try {
      return createCodeMirror(container, initial, onRun);
    } catch {
      // fall through to the textarea
    }
  }
  return createTextarea(container, initial, onRun);
}
