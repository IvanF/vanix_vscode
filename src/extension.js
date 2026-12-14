const vscode = require('vscode');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const keywords = ['import', 'export', 'as', 'fn', 'type', 'enum', 'bits', 'state', 'emitter', 'let', 'mut', 'match', 'drop', 'emit', 'latest', 'true', 'false'];
const symbols = [
  ['fn', vscode.CompletionItemKind.Function],
  ['type', vscode.CompletionItemKind.Class],
  ['enum', vscode.CompletionItemKind.Enum],
  ['state', vscode.CompletionItemKind.Variable],
  ['emitter', vscode.CompletionItemKind.Event],
];

function declarations(text) {
  const clean = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  const items = [];
  for (const [word, kind] of symbols) {
    const pattern = new RegExp('\\b' + word + '\\s+(@?[A-Za-z_][A-Za-z0-9_]*)', 'g');
    for (const match of clean.matchAll(pattern)) {
      items.push({ name: match[1], kind });
    }
  }
  return items;
}

function complete(document) {
  const seen = new Set();
  const items = [];
  for (const name of keywords) {
    seen.add(name);
    items.push(new vscode.CompletionItem(name, vscode.CompletionItemKind.Keyword));
  }
  for (const { name, kind } of declarations(document.getText())) {
    if (seen.has(name)) continue;
    seen.add(name);
    items.push(new vscode.CompletionItem(name, kind));
  }
  return items;
}

function byteOffsetToCharacter(line, byteOffset) {
  const bytes = Buffer.from(line, 'utf8').subarray(0, byteOffset);
  return Buffer.from(bytes).toString('utf8').length;
}

function activate(context) {
  const diagnostics = vscode.languages.createDiagnosticCollection('vanix');
  context.subscriptions.push(diagnostics);
  context.subscriptions.push(vscode.languages.registerCompletionItemProvider('vanix', { provideCompletionItems: complete }, '@'));

  const generations = new Map();
  async function check(document) {
    if (document.languageId !== 'vanix') return;
    const key = document.uri.toString();
    const current = (generations.get(key) || 0) + 1;
    generations.set(key, current);
    const executable = vscode.workspace.getConfiguration('vanix').get('checkerPath');
    if (!executable) {
      diagnostics.delete(document.uri);
      return;
    }
    const folder = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'vanix-check-'));
    const filename = path.join(folder, 'editor.vnx');
    try {
      await fs.promises.writeFile(filename, document.getText(), 'utf8');
      const output = await new Promise((resolve) => {
        execFile(executable, [filename], { timeout: 10000, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
          resolve({ error, stdout, stderr });
        });
      });
      if (current !== generations.get(key) || document.isClosed) return;
      if (output.error && output.error.code !== 1) {
        diagnostics.set(document.uri, [new vscode.Diagnostic(new vscode.Range(0, 0, 0, 1), output.stderr || output.error.message, vscode.DiagnosticSeverity.Error)]);
        return;
      }
      const found = [];
      for (const line of output.stdout.split('\n')) {
        const match = /^(\d+):(\d+):(\d+):([^:]+):(error|warning):(.*)$/.exec(line);
        if (!match) continue;
        const row = Math.max(0, Number(match[1]) - 1);
        if (row >= document.lineCount) continue;
        const text = document.lineAt(row).text;
        const start = byteOffsetToCharacter(text, Math.max(0, Number(match[2]) - 1));
        const end = byteOffsetToCharacter(text, Math.max(0, Number(match[2]) - 1 + Math.max(1, Number(match[3]))));
        const item = new vscode.Diagnostic(new vscode.Range(row, start, row, end), match[6], match[5] === 'error' ? vscode.DiagnosticSeverity.Error : vscode.DiagnosticSeverity.Warning);
        item.code = match[4];
        found.push(item);
      }
      diagnostics.set(document.uri, found);
    } finally {
      await fs.promises.rm(folder, { recursive: true, force: true });
    }
  }

  for (const document of vscode.workspace.textDocuments) void check(document);
  context.subscriptions.push(vscode.workspace.onDidOpenTextDocument(check));
  context.subscriptions.push(vscode.workspace.onDidChangeTextDocument(({ document }) => check(document)));
  context.subscriptions.push(vscode.workspace.onDidCloseTextDocument((document) => {
    generations.delete(document.uri.toString());
    diagnostics.delete(document.uri);
  }));
  context.subscriptions.push(vscode.workspace.onDidChangeConfiguration((event) => {
    if (event.affectsConfiguration('vanix.checkerPath')) {
      for (const document of vscode.workspace.textDocuments) void check(document);
    }
  }));
}

module.exports = { activate, deactivate() {}, declarations };
