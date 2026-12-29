const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { after, before, test } = require("node:test");
const { Client, uriOf } = require("./client");

const ROOT = path.resolve(__dirname, "..");
const ZIRCON = path.resolve(ROOT, "..", "Zircon");
const SERVER = path.join(ROOT, "bin", process.platform === "win32" ? "zircon-analyzer.exe" : "zircon-analyzer");
const INLAY_HINTS = { types: true, parameters: true, closures: true };

let folder;
let main;
let source;
let client;
let legend;

function linked() {
    if (process.platform === "win32") return [folder, "lib", ".."].join(path.sep);
    const link = `${folder} link`;
    fs.symlinkSync(folder, link);
    return link;
}

async function start(projects) {
    const started = new Client(SERVER);
    const result = await started.request("initialize", {
        processId: process.pid,
        capabilities: {},
        initializationOptions: { include: path.join(ZIRCON, "include"), projects, inlayHints: INLAY_HINTS }
    });
    started.notify("initialized", {});
    return [started, result];
}

function positionOf(text, searched, offset = 0) {
    const index = text.indexOf(searched);
    assert.notEqual(index, -1, searched);
    const lines = text.slice(0, index + offset).split("\n");
    return { line: lines.length - 1, character: lines[lines.length - 1].length };
}

async function tokenAt(file, searched) {
    const { line, character } = positionOf(fs.readFileSync(file, "utf8"), searched);
    const { data } = await client.request("textDocument/semanticTokens/full", { textDocument: { uri: uriOf(file) } });
    let [row, column] = [0, 0];

    for (let i = 0; i < data.length; i += 5) {
        column = data[i] ? data[i + 1] : column + data[i + 1];
        row += data[i];
        if (row === line && column === character) return legend.tokenTypes[data[i + 3]];
    }
}

function at(searched, offset, text = source) {
    return { textDocument: { uri: uriOf(main) }, position: positionOf(text, searched, offset) };
}

function labelsOf(completion) {
    return (completion.items || completion).map(item => item.label);
}

before(async () => {
    folder = fs.mkdtempSync(path.join(os.tmpdir(), "zircon ğ "));
    fs.cpSync(path.join(__dirname, "project"), folder, { recursive: true });
    main = path.join(folder, "main.zir");
    source = fs.readFileSync(main, "utf8").replace(/\r\n/g, "\n");
    let result;
    [client, result] = await start([{ folder, arguments: [] }]);
    legend = result.capabilities.semanticTokensProvider.legend;
    assert.ok(result.capabilities.renameProvider);
    assert.deepEqual(await client.open(main, source), []);
});

after(async () => {
    try {
        assert.equal(await client.close(), 0);
    } finally {
        client.process.kill();
        fs.rmSync(folder, { recursive: true, force: true });
    }
});

test("errors are reported and disappear", async () => {
    const diagnostics = await client.change(main, source.replace("WriteLine(square.Name());", "WriteLine(\"😀ğ\" + missing);"));
    assert.equal(diagnostics.length, 1);
    assert.match(diagnostics[0].message, /missing/);
    assert.deepEqual(diagnostics[0].range.start, { line: 13, character: 22 });
    assert.deepEqual(await client.change(main, source), []);
});

test("hover shows the declaration", async () => {
    const hover = await client.request("textDocument/hover", at("Twice(add", 1));
    assert.match(JSON.stringify(hover.contents), /Twice\(x: i32\) -> i32/);
});

test("definition is found in another file", async () => {
    const result = await client.request("textDocument/definition", at("Twice(add", 1));
    const [definition] = [result].flat();
    assert.equal(definition.uri || definition.targetUri, uriOf(path.join(folder, "lib", "Help.zir")));
    assert.deepEqual((definition.range || definition.targetSelectionRange).start, { line: 0, character: 7 });
});

test("references and rename cover all files", async () => {
    const references = await client.request("textDocument/references", { ...at("Twice(add", 1), context: { includeDeclaration: true } });
    assert.equal(references.length, 3);
    const edit = await client.request("textDocument/rename", { ...at("Twice(add", 1), newName: "Double" });
    const changes = edit.changes || Object.fromEntries(edit.documentChanges.map(change => [change.textDocument.uri, change.edits]));
    assert.equal(changes[uriOf(main)].length, 2);
    assert.equal(changes[uriOf(path.join(folder, "lib", "Help.zir"))].length, 1);
});

test("members and names are completed", async () => {
    const text = source.replace("square.Name()", "square.");
    await client.change(main, text);
    const members = labelsOf(await client.request("textDocument/completion", at("WriteLine(square.", 17, text)));
    assert.ok(members.includes("Width") && members.includes("Name"), members.join());
    await client.change(main, source);
    const names = labelsOf(await client.request("textDocument/completion", at("    total\n", 7)));
    assert.ok(names.includes("total") && names.includes("Twice"), names.join());
});

test("inlay hints and semantic tokens are sent", async () => {
    const textDocument = { uri: uriOf(main) };
    const range = { start: { line: 0, character: 0 }, end: { line: source.split("\n").length, character: 0 } };
    const hints = JSON.stringify(await client.request("textDocument/inlayHint", { textDocument, range }));
    assert.match(hints, /scale:/);
    assert.match(hints, /: i32/);
    const tokens = await client.request("textDocument/semanticTokens/full", { textDocument });
    assert.ok(tokens.data.length > 0 && tokens.data.length % 5 === 0);
});

test("constructors have the color of their class only where they are called", async () => {
    const shapes = path.join(folder, "lib", "Shapes.zir");
    assert.deepEqual(await client.open(shapes, fs.readFileSync(shapes, "utf8")), []);
    assert.equal(await tokenAt(main, "Square(4)"), "class");
    assert.equal(await tokenAt(main, "Vector<String>"), "class");
    assert.equal(await tokenAt(main, "Twice(add"), "function");
    assert.equal(await tokenAt(shapes, "Square(&mut this"), "method");
});

test("files changed on disk are read again", async () => {
    const help = path.join(folder, "lib", "Help.zir");
    const original = fs.readFileSync(help, "utf8");
    const failing = () => client.diagnostics.get(uriOf(main)).length > 0;
    fs.writeFileSync(help, original.replace("Twice", "Thrice"));
    client.notify("workspace/didChangeWatchedFiles", { changes: [{ uri: uriOf(help), type: 2 }] });
    await client.until(failing, "the error in the dependent file");
    fs.writeFileSync(help, original);
    client.notify("workspace/didChangeWatchedFiles", { changes: [{ uri: uriOf(help), type: 2 }] });
    await client.until(() => !failing(), "the error to disappear");
});

test("files opened through a link keep their addresses", async () => {
    const link = linked();
    const [other] = await start([{ folder: link, arguments: [] }]);
    const file = [link, "main.zir"].join(path.sep);
    const help = uriOf([link, "lib", "Help.zir"].join(path.sep));

    try {
        assert.deepEqual(await other.open(file, source), []);
        const place = { textDocument: { uri: uriOf(file) }, position: positionOf(source, "Twice(add", 1) };
        const [definition] = [await other.request("textDocument/definition", place)].flat();
        assert.equal(definition.uri || definition.targetUri, help);
        const edit = await other.request("textDocument/rename", { ...place, newName: "Double" });
        assert.deepEqual(Object.keys(edit.changes).sort(), [help, uriOf(file)].sort());
        assert.equal(await other.close(), 0);
    } finally {
        other.process.kill();
        if (process.platform !== "win32") fs.unlinkSync(link);
    }
});

test("the server finds no errors in its own sources", async () => {
    const file = path.join(ROOT, "server", "Main.zir");
    const [own] = await start([{ folder: ROOT, arguments: [`-I${ZIRCON}`] }]);

    try {
        assert.deepEqual(await own.open(file, fs.readFileSync(file, "utf8")), []);
        assert.deepEqual([...own.diagnostics].filter(([, diagnostics]) => diagnostics.length), []);
        assert.equal(await own.close(), 0);
    } finally {
        own.process.kill();
    }
});
