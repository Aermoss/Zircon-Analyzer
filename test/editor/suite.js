const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vscode = require("vscode");

const TIMEOUT = 60000;
const lines = [];

function report(line) {
    lines.push(line);
    fs.writeFileSync(process.env.ZIRCON_REPORT, lines.join("\n"));
}

async function until(condition, description) {
    const end = Date.now() + TIMEOUT;

    while (Date.now() < end) {
        const value = await condition();
        if (value) return value;
        await new Promise(resolve => setTimeout(resolve, 50));
    }

    throw new Error(`Timed out: ${description}`);
}

async function check(name, action) {
    try {
        await action();
        report(`ok   ${name}`);
    } catch (error) {
        report(`FAIL ${name}: ${error.stack}`);
        throw error;
    }
}

function positionOf(document, text, offset = 0) {
    const index = document.getText().indexOf(text);
    assert.notEqual(index, -1, text);
    return document.positionAt(index + offset);
}

const execute = vscode.commands.executeCommand;

async function open(name) {
    const document = await vscode.workspace.openTextDocument(path.join(vscode.workspace.workspaceFolders[0].uri.fsPath, name));
    await vscode.window.showTextDocument(document);
    return document;
}

async function colors(name) {
    const { uri } = await open(name);
    const words = new Map();

    for (const { c: text, t: scopes } of await execute("_workbench.captureSyntaxTokens", uri)) {
        if (!words.has(text)) words.set(text, scopes);
    }

    return words;
}

async function hoverAt(document, text, offset = 1) {
    return await until(async () => {
        const hovers = await execute("vscode.executeHoverProvider", document.uri, positionOf(document, text, offset));
        return hovers.flatMap(hover => hover.contents.map(content => content.value ?? content)).join("\n");
    }, `the hover of ${text}`);
}

async function hintsOf(document) {
    const range = new vscode.Range(0, 0, document.lineCount, 0);
    const hints = await until(async () => {
        const found = await execute("vscode.executeInlayHintProvider", document.uri, range);
        return found?.length ? found : undefined;
    }, "inlay hints");
    return hints.map(({ label }) => (typeof label === "string" ? label : label.map(part => part.value).join("")).trim());
}

exports.run = async () => {
    let extension;
    let document;

    await check("the package is installed", async () => {
        await execute("workbench.extensions.installExtension", vscode.Uri.file(process.env.ZIRCON_VSIX));
        extension = await until(() => vscode.extensions.getExtension("bithynia.zircon-analyzer"), "the installed extension");
        const server = path.join(extension.extensionPath, "bin", process.platform === "win32" ? "zircon-analyzer.exe" : "zircon-analyzer");
        fs.accessSync(server, fs.constants.X_OK);
    });

    await check("the extension starts", async () => {
        document = await vscode.workspace.openTextDocument(path.join(vscode.workspace.workspaceFolders[0].uri.fsPath, "main.zir"));
        await vscode.window.showTextDocument(document);
        await until(() => extension.isActive, "the activation");
    });

    await check("the server that comes with the extension answers", async () => {
        const range = new vscode.Range(0, 0, document.lineCount, 0);
        const hints = await until(async () => {
            const found = await execute("vscode.executeInlayHintProvider", document.uri, range);
            return found?.length ? found : undefined;
        }, "inlay hints");
        assert.ok(hints.some(hint => JSON.stringify(hint.label).includes("scale")));
        assert.deepEqual(vscode.languages.getDiagnostics(document.uri), []);
    });

    await check("the colors of the server are used with every theme", async () => {
        const { enabled } = vscode.workspace.getConfiguration("editor", document).get("semanticHighlighting");
        assert.equal(enabled, true);
    });

    await check("names have their colors before the server answers", async () => {
        const words = await colors("Format.zir");
        assert.match(words.get("lib"), /entity\.name\.namespace/);
        assert.match(words.get("Describe"), /entity\.name\.function/);
        assert.match(words.get("String"), /support\.class/);
        assert.match(words.get("Deposit"), /entity\.name\.function\.member/);
        assert.match(words.get("number"), /variable\.other\.property/);
        assert.match(words.get(" has "), /string\.template/);
        assert.match(words.get("f"), /storage\.type\.string/);
        const values = await colors("Values.zir");
        assert.match(values.get("SIZE"), /variable\.other\.constant/);
        assert.match(values.get("Some"), /variable\.other\.enummember/);
        assert.match(values.get("limit"), /variable\.parameter/);
        assert.match(values.get("number"), /variable\.other\.readwrite/);
        assert.match(values.get("@"), /keyword\.operator\.binding/);
        assert.match(values.get("=>"), /keyword\.operator\.arrow/);
    });

    await check("Svarog assembly has its colors in files and asm blocks", async () => {
        const words = await colors("Boot.s");
        assert.match(words.get(".global"), /storage\.type\.directive/);
        assert.match(words.get("Boot"), /entity\.name\.function/);
        assert.match(words.get("; first code"), /comment\.line/);
        assert.match(words.get("li"), /keyword\.other\.mnemonic/);
        assert.match(words.get("amoadd.w.aq"), /keyword\.other\.mnemonic/);
        assert.match(words.get("t0"), /variable\.language\.register/);
        assert.match(words.get("vector"), /constant\.language/);
        assert.match(words.get("0x2A"), /constant\.numeric/);
        assert.match(words.get("hi"), /support\.function/);
        assert.match(words.get('"ready'), /string\.quoted/);
        assert.ok([...words].some(([text, scopes]) => text.includes("adii") && scopes.trim() === "source.svarog"));
        const block = await colors("Assembly.zir");
        assert.match(block.get("again"), /entity\.name\.function/);
        assert.match(block.get("amoswap.w"), /keyword\.other\.mnemonic/);
        assert.match(block.get("tlbflush"), /constant\.language/);
        assert.match(block.get("%esi"), /variable\.language\.register/);
        assert.match(block.get("memory"), /source\.zircon/);
        assert.match(block.get("result"), /variable\.other/);
    });

    await check("format strings and visibility work in the editor", async () => {
        const format = await open("Format.zir");
        assert.match(await hoverAt(format, "balance:"), /pub\(get\) balance: i32/);
        assert.match(await hoverAt(format, "number:04"), /pub\(package\) number: i32/);
        const edit = await execute("vscode.executeDocumentRenameProvider", format.uri, positionOf(format, "balance >", 1), "money");
        assert.deepEqual(edit.entries().map(([uri, edits]) => [path.basename(uri.fsPath), edits.length]).sort(), [["Account.zir", 3], ["Format.zir", 2]]);
        const help = await execute("vscode.executeSignatureHelpProvider", format.uri, positionOf(format, "Deposit(5", 8), "(");
        assert.match(help.signatures[0].label, /amount: i32/);
        const labels = await hintsOf(format);
        assert.ok(labels.includes("number:") && labels.includes("amount:"), labels.join(" "));
        const list = await execute("vscode.executeCompletionItemProvider", format.uri, positionOf(format, "account.balance:", 8));
        const names = list.items.map(item => item.label.label || item.label);
        assert.ok(names.includes("number") && !names.includes("secret"));
    });

    await check("constant parameters, blocks and bindings work in the editor", async () => {
        const values = await open("Values.zir");
        assert.match(await hoverAt(values, "Capacity().", 1), /SIZE = 4/);
        assert.match(await hoverAt(values, "SIZE }"), /const SIZE: usize/);
        assert.match(await hoverAt(values, "small +"), /small: usize/);
        const help = await execute("vscode.executeSignatureHelpProvider", values.uri, positionOf(values, "Twice(4", 6), "(");
        assert.match(help.signatures[0].label, /value: usize/);

        for (const [name, count] of [["SIZE }", 3], ["small +", 2], ["number <", 3]]) {
            const edit = await execute("vscode.executeDocumentRenameProvider", values.uri, positionOf(values, name, 1), "renamed");
            assert.equal(edit.get(values.uri).length, count, name);
        }
    });

    await check("a definition is found in another file", async () => {
        const [definition] = await execute("vscode.executeDefinitionProvider", document.uri, positionOf(document, "Twice(add", 1));
        assert.equal(path.basename((definition.uri || definition.targetUri).fsPath), "Help.zir");
    });

    await check("errors appear while typing", async () => {
        const edit = new vscode.WorkspaceEdit();
        edit.insert(document.uri, positionOf(document, "    WriteLine(square"), "    missing;\n");
        await vscode.workspace.applyEdit(edit);
        const diagnostics = await until(() => {
            const found = vscode.languages.getDiagnostics(document.uri);
            return found.length ? found : undefined;
        }, "the error");
        assert.match(diagnostics[0].message, /missing/);
    });
};
