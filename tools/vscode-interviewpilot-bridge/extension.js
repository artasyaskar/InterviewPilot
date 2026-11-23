const vscode = require('vscode');
const http = require('http');

let debounceTimer = null;

function getPort() {
  return vscode.workspace.getConfiguration('interviewpilot').get('port', 3000);
}

function pushEditorContext() {
  const editor = vscode.window.activeTextEditor;
  if (!editor) return;

  const doc = editor.document;
  if (doc.uri.scheme !== 'file' && doc.uri.scheme !== 'untitled') return;

  const selectionText = editor.selection && !editor.selection.isEmpty
    ? doc.getText(editor.selection)
    : undefined;

  const diagnostics = vscode.languages.getDiagnostics(doc.uri)
    .slice(0, 15)
    .map((d) => ({
      line: d.range.start.line + 1,
      severity: d.severity === 0 ? 'error' : d.severity === 1 ? 'warning' : 'info',
      message: d.message,
    }));

  const payload = JSON.stringify({
    verified: true,
    source: 'vscode_api',
    file_name: doc.fileName.split(/[\\/]/).pop() || 'untitled',
    language_id: doc.languageId,
    full_text: doc.getText().slice(0, 16000),
    selected_text: selectionText ? selectionText.slice(0, 4000) : undefined,
    cursor_line: editor.selection.active.line + 1,
    updated_at: new Date().toISOString(),
    diagnostics,
  });

  const req = http.request({
    hostname: '127.0.0.1',
    port: getPort(),
    path: '/api/editor-context',
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(payload),
    },
    timeout: 1500,
  });

  req.on('error', () => {
    // Silent ignore when InterviewPilot is not running
  });
  req.write(payload);
  req.end();
}

function schedulePush() {
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(pushEditorContext, 400);
}

function activate(context) {
  context.subscriptions.push(
    vscode.window.onDidChangeActiveTextEditor(() => schedulePush()),
    vscode.workspace.onDidChangeTextDocument(() => schedulePush()),
    vscode.window.onDidChangeTextEditorSelection(() => schedulePush()),
    vscode.languages.onDidChangeDiagnostics(() => schedulePush())
  );
  schedulePush();
}

function deactivate() {
  if (debounceTimer) clearTimeout(debounceTimer);
}

module.exports = { activate, deactivate };
