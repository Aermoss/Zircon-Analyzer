import * as vscode from "vscode";
import * as fs from "node:fs";
import * as path from "node:path";
import { AnalyzerServer, toRange } from "./server";

export interface Supplement {
    hover(document: vscode.TextDocument, position: vscode.Position): vscode.Hover | undefined;
    completions(document: vscode.TextDocument, position: vscode.Position): vscode.CompletionItem[] | undefined;
    actions(document: vscode.TextDocument, diagnostics: readonly vscode.Diagnostic[]): vscode.CodeAction[];
}

interface Fallback {
    capability: string;
    register: () => vscode.Disposable;
    active?: vscode.Disposable;
}

const METHODS: Record<string, string> = {
    hoverProvider: "textDocument/hover",
    definitionProvider: "textDocument/definition",
    typeDefinitionProvider: "textDocument/typeDefinition",
    implementationProvider: "textDocument/implementation",
    referencesProvider: "textDocument/references",
    documentHighlightProvider: "textDocument/documentHighlight",
    renameProvider: "textDocument/rename",
    completionProvider: "textDocument/completion",
    signatureHelpProvider: "textDocument/signatureHelp",
    inlayHintProvider: "textDocument/inlayHint",
    semanticTokensProvider: "textDocument/semanticTokens/full",
    documentSymbolProvider: "textDocument/documentSymbol",
    workspaceSymbolProvider: "workspace/symbol",
    foldingRangeProvider: "textDocument/foldingRange",
    selectionRangeProvider: "textDocument/selectionRange",
    codeActionProvider: "textDocument/codeAction"
};

const FOLDING_KINDS: Record<string, vscode.FoldingRangeKind> = {
    comment: vscode.FoldingRangeKind.Comment,
    imports: vscode.FoldingRangeKind.Imports,
    region: vscode.FoldingRangeKind.Region
};

const KEYWORD_KIND = 14;
const SNIPPET_KIND = 15;
const SNIPPET_FORMAT = 2;
const KEEP_WHITESPACE = 1;
const COMPLETION_ATTEMPTS = 8;
const STATEMENT_END = /[;}]$/;

const interrupted = (): Error => new vscode.CancellationError();
const unanswered = (): Error => new Error("The analyzer could not answer, try again.");

function toList<T>(result: any, convert: (item: any) => T): T[] | undefined {
    if (!result) return undefined;
    return (Array.isArray(result) ? result : [result]).map(convert);
}

function toText(value: any): string | vscode.MarkdownString | undefined {
    if (!value) return undefined;
    if (typeof value === "string") return value;
    return value.kind === "markdown" ? new vscode.MarkdownString(value.value) : value.value;
}

function toMarkdown(value: any): vscode.MarkdownString {
    if (typeof value === "string") return new vscode.MarkdownString(value);
    if (value.language) return new vscode.MarkdownString().appendCodeblock(value.value, value.language);
    return value.kind === "plaintext" ? new vscode.MarkdownString().appendText(value.value) : new vscode.MarkdownString(value.value);
}

function toPosition(position: any): vscode.Position {
    return new vscode.Position(position.line, position.character);
}

function toLocation(item: any): vscode.Location {
    return new vscode.Location(vscode.Uri.parse(item.uri), item.range ? toRange(item.range) : new vscode.Range(0, 0, 0, 0));
}

function toLink(item: any): vscode.LocationLink {
    if (!item.targetUri) {
        const location = toLocation(item);
        return { targetUri: location.uri, targetRange: location.range };
    }

    return {
        originSelectionRange: item.originSelectionRange && toRange(item.originSelectionRange),
        targetUri: vscode.Uri.parse(item.targetUri),
        targetRange: toRange(item.targetRange),
        targetSelectionRange: toRange(item.targetSelectionRange)
    };
}

function toLocations(result: any): vscode.Location[] | vscode.LocationLink[] | undefined {
    const items = toList(result, item => item);
    return items?.some(item => item.targetUri) ? items.map(toLink) : items?.map(toLocation);
}

function toTextEdit(item: any): vscode.TextEdit {
    return new vscode.TextEdit(toRange(item.range), item.newText);
}

function toCommand(item: any): vscode.Command | undefined {
    return item && { title: item.title, command: item.command, arguments: item.arguments };
}

function toWorkspaceEdit(item: any): vscode.WorkspaceEdit {
    const result = new vscode.WorkspaceEdit();

    const replace = (uri: string, edits: any[]): void => {
        for (const edit of edits) result.replace(vscode.Uri.parse(uri), toRange(edit.range), edit.newText);
    };

    if (item.documentChanges) {
        for (const change of item.documentChanges) {
            switch (change.kind) {
                case "create": result.createFile(vscode.Uri.parse(change.uri), change.options); break;
                case "rename": result.renameFile(vscode.Uri.parse(change.oldUri), vscode.Uri.parse(change.newUri), change.options); break;
                case "delete": result.deleteFile(vscode.Uri.parse(change.uri), change.options); break;
                default: replace(change.textDocument.uri, change.edits);
            }
        }
    } else {
        for (const [uri, edits] of Object.entries<any[]>(item.changes || {})) replace(uri, edits);
    }

    return result;
}

function toCompletionRange(edit: any): vscode.Range | { inserting: vscode.Range; replacing: vscode.Range } {
    return edit.range ? toRange(edit.range) : { inserting: toRange(edit.insert), replacing: toRange(edit.replace) };
}

function limitRange(range: vscode.Range, end: vscode.Position): vscode.Range {
    return range.end.isAfter(end) ? new vscode.Range(range.start, end) : range;
}

function limitCompletion(item: vscode.CompletionItem, end: vscode.Position): void {
    if (item.range instanceof vscode.Range) {
        item.range = limitRange(item.range, end);
    } else if (item.range) {
        item.range = { inserting: limitRange(item.range.inserting, end), replacing: limitRange(item.range.replacing, end) };
    }
}

function toCompletion(item: any, defaults: any): vscode.CompletionItem {
    const label = item.labelDetails ? { label: item.label, detail: item.labelDetails.detail, description: item.labelDetails.description } : item.label;
    const result = new vscode.CompletionItem(label, item.kind ? item.kind - 1 : undefined);
    const text = item.textEdit?.newText ?? (defaults.editRange && item.textEditText) ?? item.insertText ?? item.label;
    const format = item.insertTextFormat ?? defaults.insertTextFormat;

    if (item.textEdit) {
        result.range = toCompletionRange(item.textEdit);
    } else if (defaults.editRange) {
        result.range = toCompletionRange(defaults.editRange.insert ? defaults.editRange : { range: defaults.editRange });
    }

    result.insertText = format === SNIPPET_FORMAT ? new vscode.SnippetString(text) : text;
    result.tags = item.tags || (item.deprecated ? [vscode.CompletionItemTag.Deprecated] : undefined);
    result.detail = item.detail;
    result.documentation = toText(item.documentation);
    result.sortText = item.sortText;
    result.filterText = item.filterText;
    result.preselect = item.preselect;
    result.commitCharacters = item.commitCharacters ?? defaults.commitCharacters;
    result.keepWhitespace = (item.insertTextMode ?? defaults.insertTextMode) === KEEP_WHITESPACE || undefined;
    result.additionalTextEdits = item.additionalTextEdits?.map(toTextEdit);
    result.command = toCommand(item.command);
    return result;
}

function toSignatureHelp(item: any): vscode.SignatureHelp {
    const result = new vscode.SignatureHelp();
    result.activeSignature = item.activeSignature ?? 0;
    result.activeParameter = item.activeParameter ?? 0;

    result.signatures = item.signatures.map((signature: any) => {
        const information = new vscode.SignatureInformation(signature.label, toText(signature.documentation));
        information.parameters = (signature.parameters || []).map((parameter: any) => new vscode.ParameterInformation(parameter.label, toText(parameter.documentation)));
        if (typeof signature.activeParameter === "number") information.activeParameter = signature.activeParameter;
        return information;
    });

    return result;
}

function toHint(item: any): vscode.InlayHint {
    const label = typeof item.label === "string" ? item.label : item.label.map((part: any) => {
        const result = new vscode.InlayHintLabelPart(part.value);
        result.tooltip = toText(part.tooltip);
        result.location = part.location && toLocation(part.location);
        result.command = toCommand(part.command);
        return result;
    });

    const hint = new vscode.InlayHint(toPosition(item.position), label, item.kind);
    hint.tooltip = toText(item.tooltip);
    hint.textEdits = item.textEdits?.map(toTextEdit);
    hint.paddingLeft = item.paddingLeft;
    hint.paddingRight = item.paddingRight;
    return hint;
}

function toDocumentSymbol(item: any): vscode.DocumentSymbol {
    const selection = toRange(item.selectionRange);
    const result = new vscode.DocumentSymbol(item.name || "?", item.detail || "", item.kind - 1, toRange(item.range).union(selection), selection);
    result.tags = item.tags;
    result.children = (item.children || []).map(toDocumentSymbol);
    return result;
}

function toSymbolInformation(item: any): vscode.SymbolInformation {
    const result = new vscode.SymbolInformation(item.name, item.kind - 1, item.containerName || "", toLocation(item.location));
    result.tags = item.tags;
    return result;
}

function toSelectionRange(item: any): vscode.SelectionRange {
    const ranges = [toRange(item.range)];

    for (let parent = item.parent; parent; parent = parent.parent) {
        const range = toRange(parent.range);
        if (range.contains(ranges[0]) && !range.isEqual(ranges[0])) ranges.unshift(range);
    }

    return ranges.reduce<vscode.SelectionRange | undefined>((parent, range) => new vscode.SelectionRange(range, parent), undefined)!;
}

function toFoldingRange(item: any): vscode.FoldingRange {
    return new vscode.FoldingRange(item.startLine, item.endLine, FOLDING_KINDS[item.kind]);
}

function fromPosition(position: vscode.Position): unknown {
    return { line: position.line, character: position.character };
}

function fromRange(range: vscode.Range): unknown {
    return { start: fromPosition(range.start), end: fromPosition(range.end) };
}

function fromDiagnostic(diagnostic: vscode.Diagnostic): unknown {
    return {
        range: fromRange(diagnostic.range),
        severity: diagnostic.severity + 1,
        code: typeof diagnostic.code === "object" ? diagnostic.code.value : diagnostic.code,
        source: diagnostic.source,
        message: diagnostic.message,
        tags: diagnostic.tags
    };
}

function identify(document: vscode.TextDocument): unknown {
    return { uri: document.uri.toString() };
}

function locate(document: vscode.TextDocument, position: vscode.Position): object {
    return { textDocument: identify(document), position: fromPosition(position) };
}

function labelOf(item: vscode.CompletionItem): string {
    return typeof item.label === "string" ? item.label : item.label.label;
}

function characterBeforeWord(document: vscode.TextDocument, position: vscode.Position): string {
    return /(.?)[A-Za-z0-9_]*$/.exec(document.lineAt(position.line).text.slice(0, position.character))?.[1] || "";
}

function isStatementSnippet(item: any): boolean {
    if (item.kind === SNIPPET_KIND) return true;
    return item.kind === KEYWORD_KIND && item.insertTextFormat === SNIPPET_FORMAT && STATEMENT_END.test(item.textEdit?.newText ?? item.insertText ?? "");
}

function snippetPrefixes(directory: string): Set<string> {
    try {
        const snippets: Record<string, { prefix: string | string[] }> = JSON.parse(fs.readFileSync(path.join(directory, "snippets", "zircon.json"), "utf8"));
        return new Set(Object.values(snippets).flatMap(snippet => snippet.prefix));
    } catch {
        return new Set();
    }
}

export class LanguageFeatures implements vscode.Disposable {
    private readonly fallbacks: Fallback[] = [];
    private readonly snippets: Set<string>;
    private readonly subscription: vscode.Disposable;
    private registered: vscode.Disposable[] = [];

    constructor(
        private readonly server: AnalyzerServer,
        private readonly selector: vscode.DocumentFilter,
        private readonly supplement: Supplement,
        directory: string
    ) {
        this.snippets = snippetPrefixes(directory);
        this.subscription = server.onDidChangeState(() => this.update());
    }

    fallback(capability: string, register: () => vscode.Disposable): void {
        this.fallbacks.push({ capability, register });
    }

    dispose(): void {
        this.subscription.dispose();
        for (const provider of this.registered) provider.dispose();
        for (const fallback of this.fallbacks) fallback.active?.dispose();
    }

    private offers(capability: string): boolean {
        return this.server.supports(capability, METHODS[capability]);
    }

    private update(): void {
        if (this.server.state === "starting") return;
        const previous = this.registered;
        this.registered = this.server.state === "running" ? this.register() : [];

        for (const fallback of this.fallbacks) {
            const offered = this.offers(fallback.capability);

            if (offered) {
                fallback.active?.dispose();
                fallback.active = undefined;
            } else if (!fallback.active) {
                fallback.active = fallback.register();
            }
        }

        for (const provider of previous) provider.dispose();
    }

    private register(): vscode.Disposable[] {
        const { server, selector } = this;
        const capabilities = server.capabilities;
        const providers: vscode.Disposable[] = [];

        const add = (capability: string, register: () => vscode.Disposable): void => {
            if (this.offers(capability)) providers.push(register());
        };

        const locations = async (method: string, document: vscode.TextDocument, position: vscode.Position, token: vscode.CancellationToken) =>
            toLocations(await server.request(method, locate(document, position), token));

        add("hoverProvider", () => vscode.languages.registerHoverProvider(selector, {
            provideHover: (document, position, token) => this.hover(document, position, token)
        }));

        add("definitionProvider", () => vscode.languages.registerDefinitionProvider(selector, {
            provideDefinition: (document, position, token) => locations("textDocument/definition", document, position, token)
        }));

        add("typeDefinitionProvider", () => vscode.languages.registerTypeDefinitionProvider(selector, {
            provideTypeDefinition: (document, position, token) => locations("textDocument/typeDefinition", document, position, token)
        }));

        add("implementationProvider", () => vscode.languages.registerImplementationProvider(selector, {
            provideImplementation: (document, position, token) => locations("textDocument/implementation", document, position, token)
        }));

        add("referencesProvider", () => vscode.languages.registerReferenceProvider(selector, {
            async provideReferences(document, position, context, token) {
                const parameters = { ...locate(document, position), context: { includeDeclaration: context.includeDeclaration } };
                return toList(await server.request("textDocument/references", parameters, token), toLocation);
            }
        }));

        add("documentHighlightProvider", () => vscode.languages.registerDocumentHighlightProvider(selector, {
            async provideDocumentHighlights(document, position, token) {
                const result = await server.request("textDocument/documentHighlight", locate(document, position), token);
                return toList(result, item => new vscode.DocumentHighlight(toRange(item.range), (item.kind || 1) - 1));
            }
        }));

        add("renameProvider", () => vscode.languages.registerRenameProvider(selector, {
            provideRenameEdits: (document, position, name, token) => this.rename(document, position, name, token),
            prepareRename: capabilities.renameProvider.prepareProvider && server.supports("renameProvider", "textDocument/prepareRename")
                ? (document, position, token) => this.prepareRename(document, position, token)
                : undefined
        }));

        add("completionProvider", () => this.registerCompletion(capabilities.completionProvider));

        add("signatureHelpProvider", () => vscode.languages.registerSignatureHelpProvider(selector, {
            async provideSignatureHelp(document, position, token, context) {
                const active = context.activeSignatureHelp;

                const parameters = {
                    ...locate(document, position),
                    context: {
                        triggerKind: context.triggerKind,
                        triggerCharacter: context.triggerCharacter,
                        isRetrigger: context.isRetrigger,
                        activeSignatureHelp: active && {
                            signatures: active.signatures.map(signature => ({ label: signature.label, parameters: signature.parameters.map(parameter => ({ label: parameter.label })) })),
                            activeSignature: active.activeSignature,
                            activeParameter: active.activeParameter
                        }
                    }
                };

                const result = await server.request("textDocument/signatureHelp", parameters, token);
                return result?.signatures?.length ? toSignatureHelp(result) : undefined;
            }
        }, {
            triggerCharacters: capabilities.signatureHelpProvider.triggerCharacters || ["(", ","],
            retriggerCharacters: capabilities.signatureHelpProvider.retriggerCharacters || [",", ")"]
        }));

        add("inlayHintProvider", () => vscode.languages.registerInlayHintsProvider(selector, {
            onDidChangeInlayHints: server.onDidAnalyze,
            async provideInlayHints(document, range, token) {
                const parameters = { textDocument: identify(document), range: fromRange(range) };
                return toList(await server.request("textDocument/inlayHint", parameters, token, { interrupted }), toHint);
            }
        }));

        add("semanticTokensProvider", () => {
            const { legend, full } = capabilities.semanticTokensProvider;
            if (!full) return new vscode.Disposable(() => undefined);

            return vscode.languages.registerDocumentSemanticTokensProvider(selector, {
                onDidChangeSemanticTokens: server.onDidAnalyze,
                async provideDocumentSemanticTokens(document, token) {
                    const result = await server.request("textDocument/semanticTokens/full", { textDocument: identify(document) }, token, { interrupted });
                    return result && new vscode.SemanticTokens(new Uint32Array(result.data), result.resultId);
                }
            }, new vscode.SemanticTokensLegend(legend.tokenTypes, legend.tokenModifiers));
        });

        add("documentSymbolProvider", () => vscode.languages.registerDocumentSymbolProvider(selector, {
            async provideDocumentSymbols(document, token) {
                const result = await server.request("textDocument/documentSymbol", { textDocument: identify(document) }, token);
                return result?.[0]?.location ? toList(result, toSymbolInformation) : toList(result, toDocumentSymbol);
            }
        }));

        add("workspaceSymbolProvider", () => vscode.languages.registerWorkspaceSymbolProvider({
            provideWorkspaceSymbols: async (query, token) => toList(await server.request("workspace/symbol", { query }, token), toSymbolInformation)
        }));

        add("foldingRangeProvider", () => vscode.languages.registerFoldingRangeProvider(selector, {
            async provideFoldingRanges(document, _context, token) {
                return toList(await server.request("textDocument/foldingRange", { textDocument: identify(document) }, token), toFoldingRange);
            }
        }));

        add("selectionRangeProvider", () => vscode.languages.registerSelectionRangeProvider(selector, {
            async provideSelectionRanges(document, positions, token) {
                const parameters = { textDocument: identify(document), positions: positions.map(fromPosition) };
                return toList(await server.request("textDocument/selectionRange", parameters, token), toSelectionRange);
            }
        }));

        add("codeActionProvider", () => {
            const kinds: string[] = capabilities.codeActionProvider.codeActionKinds || ["quickfix"];

            return vscode.languages.registerCodeActionsProvider(selector, {
                provideCodeActions: (document, range, context, token) => this.actions(document, range, context, token)
            }, { providedCodeActionKinds: [...new Set(["quickfix", ...kinds])].map(kind => vscode.CodeActionKind.Empty.append(kind)) });
        });

        return providers;
    }

    private async hover(document: vscode.TextDocument, position: vscode.Position, token: vscode.CancellationToken): Promise<vscode.Hover | undefined> {
        const result = await this.server.request("textDocument/hover", locate(document, position), token);
        const contents = toList(result?.contents, toMarkdown)?.filter(content => content.value);
        if (contents?.length) return new vscode.Hover(contents, result.range && toRange(result.range));
        return token.isCancellationRequested ? undefined : this.supplement.hover(document, position);
    }

    private async prepareRename(document: vscode.TextDocument, position: vscode.Position, token: vscode.CancellationToken): Promise<vscode.Range | { range: vscode.Range; placeholder: string }> {
        const result = await this.server.request("textDocument/prepareRename", locate(document, position), token, { report: true, interrupted: unanswered });
        if (result?.start) return toRange(result);
        if (result?.range) return { range: toRange(result.range), placeholder: result.placeholder ?? document.getText(toRange(result.range)) };
        const word = result?.defaultBehavior && document.getWordRangeAtPosition(position);
        if (word) return word;
        throw new Error("This element cannot be renamed.");
    }

    private async rename(document: vscode.TextDocument, position: vscode.Position, newName: string, token: vscode.CancellationToken): Promise<vscode.WorkspaceEdit> {
        const result = await this.server.request("textDocument/rename", { ...locate(document, position), newName }, token, { report: true, interrupted: unanswered });
        if (!result) throw new Error("This element cannot be renamed.");
        return toWorkspaceEdit(result);
    }

    private async complete(document: vscode.TextDocument, position: vscode.Position, parameters: unknown, token: vscode.CancellationToken): Promise<{ result: any; late: boolean } | undefined> {
        const prefix = (): string | undefined => position.line < document.lineCount ? document.lineAt(position.line).text.slice(0, position.character) : undefined;
        const original = prefix();

        for (let attempt = 0; attempt < COMPLETION_ATTEMPTS; attempt++) {
            try {
                return { result: await this.server.request("textDocument/completion", parameters, token, { interrupted }), late: attempt > 0 };
            } catch {
                if (token.isCancellationRequested || !this.offers("completionProvider") || prefix() !== original) return undefined;
            }
        }

        return undefined;
    }

    private registerCompletion(options: any): vscode.Disposable {
        const { server } = this;
        const triggers: string[] = options.triggerCharacters || [];
        const originals = new WeakMap<vscode.CompletionItem, any>();

        return vscode.languages.registerCompletionItemProvider(this.selector, {
            provideCompletionItems: async (document, position, token, context) => {
                const known = !context.triggerCharacter || triggers.includes(context.triggerCharacter);

                const parameters = {
                    ...locate(document, position),
                    context: { triggerKind: known ? context.triggerKind + 1 : 1, triggerCharacter: known ? context.triggerCharacter : undefined }
                };

                const answer = await this.complete(document, position, parameters, token);
                if (!answer) return undefined;
                const { result, late } = answer;
                const before = characterBeforeWord(document, position);
                const defaults = result?.itemDefaults || {};
                const items: vscode.CompletionItem[] = [];

                for (const original of Array.isArray(result) ? result : result?.items || []) {
                    if (isStatementSnippet(original) && !/[.:]/.test(before) && this.snippets.has(original.label)) continue;
                    const item = toCompletion(original, defaults);
                    if (late) limitCompletion(item, position);
                    originals.set(item, { data: defaults.data, ...original });
                    items.push(item);
                }

                if (!items.length || before === "@") {
                    const labels = new Set(items.map(labelOf));
                    items.push(...(this.supplement.completions(document, position) || []).filter(item => !labels.has(labelOf(item))));
                }

                return new vscode.CompletionList(items, Boolean(result?.isIncomplete));
            },
            resolveCompletionItem: options.resolveProvider ? async (item, token) => {
                const original = originals.get(item);
                const result = original && await server.request("completionItem/resolve", original, token);
                if (!result) return item;
                item.detail = result.detail ?? item.detail;
                item.documentation = toText(result.documentation) ?? item.documentation;
                item.additionalTextEdits = result.additionalTextEdits?.map(toTextEdit) ?? item.additionalTextEdits;
                return item;
            } : undefined
        }, ...new Set([...triggers, "@"]));
    }

    private async actions(document: vscode.TextDocument, range: vscode.Range, context: vscode.CodeActionContext, token: vscode.CancellationToken): Promise<Array<vscode.CodeAction | vscode.Command> | undefined> {
        const parameters = {
            textDocument: identify(document),
            range: fromRange(range),
            context: { diagnostics: context.diagnostics.map(fromDiagnostic), only: context.only && [context.only.value], triggerKind: context.triggerKind }
        };

        const items: any[] = await this.server.request("textDocument/codeAction", parameters, token) || [];
        if (token.isCancellationRequested) return undefined;
        const solved = new Set<vscode.Diagnostic>();

        const results = items.map(item => {
            if (typeof item.command === "string") return toCommand(item)!;
            const action = new vscode.CodeAction(item.title, item.kind ? vscode.CodeActionKind.Empty.append(item.kind) : undefined);

            action.diagnostics = item.diagnostics?.map((wanted: any) => {
                const position = toRange(wanted.range);
                const diagnostic = context.diagnostics.find(candidate => candidate.message === wanted.message && candidate.range.isEqual(position));
                return diagnostic || new vscode.Diagnostic(position, wanted.message, (wanted.severity || 1) - 1);
            });

            if (action.kind && vscode.CodeActionKind.QuickFix.contains(action.kind)) action.diagnostics?.forEach(diagnostic => solved.add(diagnostic));
            action.edit = item.edit && toWorkspaceEdit(item.edit);
            action.command = toCommand(item.command);
            action.isPreferred = item.isPreferred;
            action.disabled = item.disabled;
            return action;
        });

        const text = JSON.stringify(items);

        const wanted = !context.only || context.only.contains(vscode.CodeActionKind.QuickFix);

        const missing = (wanted ? this.supplement.actions(document, context.diagnostics) : []).filter(action => {
            const target = /use ([A-Za-z0-9_:]+);/.exec(action.title)?.[1];
            return !action.diagnostics?.some(diagnostic => solved.has(diagnostic)) && !(target && text.includes(target));
        });

        return [...results, ...missing];
    }
}
