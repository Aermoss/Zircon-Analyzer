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

test("const parameters, const blocks and bindings are understood", async () => {
    const file = path.join(folder, "Values.zir");
    const text = fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n");
    const place = (searched, offset = 0) => ({ textDocument: { uri: uriOf(file) }, position: positionOf(text, searched, offset) });
    assert.deepEqual(await client.open(file, text), []);

    for (const [use, name, count] of [["SIZE }", "SIZE: usize", 3], ["number <", "number)", 3], ["small +", "small @", 2], ["Twice(4)", "Twice(value", 3], ["Twice(2)", "Twice(value", 3]]) {
        const [definition] = [await client.request("textDocument/definition", place(use))].flat();
        assert.deepEqual((definition.range || definition.targetSelectionRange).start, positionOf(text, name), use);
        const references = await client.request("textDocument/references", { ...place(use), context: { includeDeclaration: true } });
        assert.equal(references.length, count, use);
    }

    const hover = await client.request("textDocument/hover", place("Capacity().", 1));
    assert.match(JSON.stringify(hover.contents), /SIZE = 4/);
    const parameter = await client.request("textDocument/hover", place("SIZE }"));
    assert.match(JSON.stringify(parameter.contents), /const SIZE: usize/);
    assert.equal(await tokenAt(file, "SIZE }"), "variable");
    assert.equal(await tokenAt(file, "T, const"), "typeParameter");
    assert.ok(labelsOf(await client.request("textDocument/completion", place("SIZE }", 2))).includes("SIZE"));
});

test("an unfinished const function is not computed", async () => {
    const file = path.join(folder, "Values.zir");
    const text = fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n");

    for (const body of ["value *", "value * 2; let", "match value { 1 ="]) {
        const reported = await client.change(file, text.replace("value * 2", body));
        assert.ok(reported.length > 0, body);
    }

    for (const argument of [", ", "4."]) {
        const changed = text.replace("Twice(4)", `Twice(${argument})`);
        await client.change(file, changed);
        const position = positionOf(changed, `Twice(${argument})`, argument === ", " ? 6 : 8);
        const help = await client.request("textDocument/signatureHelp", { textDocument: { uri: uriOf(file) }, position });
        assert.match(help.signatures[0].label, /^Twice\(/);
    }

    assert.deepEqual(await client.change(file, text), []);
});

test("format strings and visibility are understood", async () => {
    const file = path.join(folder, "Format.zir");
    const text = fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n");
    const place = (searched, offset = 0) => ({ textDocument: { uri: uriOf(file) }, position: positionOf(text, searched, offset) });
    assert.deepEqual(await client.open(file, text), []);

    const members = labelsOf(await client.request("textDocument/completion", place("account.balance:", 8)));
    assert.ok(members.includes("balance") && members.includes("number") && members.includes("Deposit"));
    assert.ok(!members.includes("secret") && !members.includes("Hidden"));

    const hover = await client.request("textDocument/hover", place("balance:", 1));
    assert.match(JSON.stringify(hover.contents), /pub\(get\) balance: i32/);
    const references = await client.request("textDocument/references", { ...place("account.number"), context: { includeDeclaration: true } });
    assert.equal(references.length, 3);
    const edit = await client.request("textDocument/rename", { ...place("balance >", 1), newName: "money" });
    assert.equal(edit.changes[uriOf(file)].length, 2);

    const width = await client.request("textDocument/references", { ...place("{width}", 2), context: { includeDeclaration: true } });
    assert.equal(width.length, 2);

    const reported = await client.change(file, text.replace("account.Deposit(5);", "account.balance = 5;"));
    assert.ok(reported.some(diagnostic => diagnostic.message.includes("'balance' is 'pub(get)'")));
    const changed = text.replace("{account.number:04}", "{account.}");
    await client.change(file, changed);
    const unfinished = { textDocument: { uri: uriOf(file) }, position: positionOf(changed, "{account.}", 9) };
    assert.ok(labelsOf(await client.request("textDocument/completion", unfinished)).includes("number"));
    assert.deepEqual(await client.change(file, text), []);
});

test("visibility decides what is offered and fixed", async () => {
    const file = path.join(folder, "Format.zir");
    const text = fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n");

    const ask = async (method, addition, extra = {}) => {
        const [before, after] = addition.split("|");
        const changed = text + before + after;
        const diagnostics = await client.change(file, changed);
        const position = positionOf(changed, before, before.length);
        const context = { diagnostics };
        return client.request("textDocument/" + method, { textDocument: { uri: uriOf(file) }, position, range: { start: position, end: position }, context, ...extra });
    };

    const fields = labelsOf(await ask("completion", "\nfn Open(account: &Account) { let Account { |, .. } = account; }\n"));
    assert.ok(fields.includes("balance") && fields.includes("number") && !fields.includes("secret"));
    assert.ok(labelsOf(await ask("completion", "\nstruct Pair { x: i32, | }\n")).includes("pub(get)"));
    assert.ok(!labelsOf(await ask("completion", "\nextend i32 { | }\n")).includes("pub(get)"));

    await client.change(file, "pub st");
    const first = { textDocument: { uri: uriOf(file) }, position: { line: 0, character: 6 } };
    assert.ok(labelsOf(await client.request("textDocument/completion", first)).includes("struct"));

    const help = await ask("signatureHelp", "\nfn Add(left: i32, right: i32) -> i32 { left + right }\nfn Sum() { let text = f\"{Add(1, |\"; }\n");
    assert.equal(help.activeParameter ?? help.signatures[0].activeParameter, 1);

    const actions = await ask("codeAction", "\nprotocol Named { fn Name(&this) -> i32; }\nstruct Pai|r: Named { x: i32; pub(package) fn Name(&this) -> i32 { 1 } }\n");
    assert.ok(actions.some(action => action.title === "Declare 'Name' with 'pub'"));
    assert.ok(!actions.some(action => action.title === "Implement the missing members"));
    assert.deepEqual(await client.change(file, text), []);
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
