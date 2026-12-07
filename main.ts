import {
	App,
	Editor,
	Notice,
	Plugin,
	TFile,
	FuzzySuggestModal,
	FuzzyMatch,
	PluginSettingTab,
	Setting,
	MarkdownRenderer,
	Pos,
	normalizePath,
} from "obsidian";
import { getSearchParagraphs, getBlockInsertion, blockIdText, SearchBlock } from "./search-blocks";

// --- 기본 설정 및 데이터 구조 ---
const EN_STOPWORDS = new Set([
	"i", "me", "my", "myself", "we", "our", "ours", "he", "him", "his", "she", "her", "it", "its", "they", "them", "their", "what", "which", "who", "this", "that", "these", "those", "am", "is", "are", "was", "were", "be", "been", "a", "an", "the", "and", "but", "if", "or", "as", "of", "at", "by", "for", "with", "to", "from", "in", "out", "on", "off",
]);
const KO_STOPWORDS = new Set([
	"이", "가", "은", "는", "을", "를", "의", "에", "에서", "와", "과", "도", "으로", "로", "만", "뿐", "그리고", "그래서", "그러나", "하지만", "그", "저", "것", "수", "때", "곳", "들", "명",
]);
const DEFAULT_STOPWORDS = new Set([...EN_STOPWORDS, ...KO_STOPWORDS]);

function tokenize(text: string): string[] {
	return text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

interface EasyLinkSettings {
	foldersToIgnore: string[];
	maxResults: number;
	minScore: number;
	useDefaultStopwords: boolean;
	customStopwords: string[];
	searchCurrentFile: boolean;
	headersOnlyByDefault: boolean;
}

const DEFAULT_SETTINGS: EasyLinkSettings = {
	foldersToIgnore: [],
	maxResults: 25,
	minScore: 0.1,
	useDefaultStopwords: true,
	customStopwords: [],
	searchCurrentFile: false,
	headersOnlyByDefault: false,
};

interface SearchResult {
	file: TFile;
	content: string;
	score: number;
	type: "file" | "heading" | "block";
	linkTarget: string;
	position?: Pos;
	block?: SearchBlock;
}

// --- 메인 플러그인 클래스 ---
export default class EasyLinkPlugin extends Plugin {
	settings: EasyLinkSettings;
	private isSearching = false;
	private combinedStopwords: Set<string>;

	async onload() {
		await this.loadSettings();
		this.updateStopwords();
		this.addRibbonIcon("link", "EasyLink: Find similar notes", () =>
			this.triggerSearch()
		);
		this.addCommand({
			id: "find-similar-content",
			name: "Find similar content for selection",
			editorCallback: (editor) => this.triggerSearch(editor),
		});
		this.addSettingTab(new EasyLinkSettingTab(this.app, this));
		this.registerEvent(
			this.app.workspace.on("editor-menu", (menu, editor) => {
				if (editor.getSelection()) {
					menu.addItem((item) => {
						item.setTitle("EasyLink: Find similar content")
							.setIcon("link")
							.onClick(() => this.triggerSearch(editor));
					});
				}
			})
		);
	}

	triggerSearch(editor?: Editor) {
		const activeEditor = editor || this.app.workspace.activeEditor?.editor;
		if (activeEditor) {
			const selectedText = activeEditor.getSelection();
			if (selectedText.trim() !== "") {
				this.findAndShowSimilarContent(selectedText, activeEditor);
			} else {
				new Notice("Please select text to find similar notes.");
			}
		} else {
			new Notice("Please open a note and select text first.");
		}
	}

	async saveSettings() {
		await this.saveData(this.settings);
		this.updateStopwords();
	}

	updateStopwords() {
		const custom = new Set(this.settings.customStopwords.flatMap(tokenize));
		this.combinedStopwords = this.settings.useDefaultStopwords
			? new Set([...DEFAULT_STOPWORDS, ...custom])
			: custom;
	}

	async loadSettings() {
		this.settings = Object.assign(
			{},
			DEFAULT_SETTINGS,
			await this.loadData()
		);
	}

	async findAndShowSimilarContent(query: string, editor: Editor) {
		if (this.isSearching) {
			new Notice("A search is already in progress.");
			return;
		}
		this.isSearching = true;

		let notice: Notice | null = null;
		const noticeTimeout = setTimeout(() => {
			notice = new Notice(
				`EasyLink: Searching for "${query.trim()}"...`,
				0
			);
		}, 500);

		try {
			const cleanQuery = query.trim();
			if (cleanQuery.length < 1) {
				new Notice("Please select at least 1 character.");
				return;
			}

			const queryWords = new Set(
				tokenize(cleanQuery).filter(word => !this.combinedStopwords.has(word))
			);

			if (queryWords.size === 0 && cleanQuery.length > 0) {
				new Notice("Query contains only common words. Please try a more specific query.");
				return;
			}

			const searchTerms = queryWords;

			const engine = new SearchEngine(this.app, this.settings, this.combinedStopwords);
			const results = await engine.performSearch(searchTerms);

			const filteredResults = results.filter((r) => r.score >= this.settings.minScore);

			if (filteredResults.length > 0) {
				new AdvancedResultModal(
					this.app,
					this,
					filteredResults,
					editor,
					query,
					searchTerms
				).open();
			} else {
				if (results.length > 0) {
					new Notice("Found results, but they were below your minimum score setting.");
				} else {
					new Notice("No similar content found.");
				}
			}
		} catch (error) {
			new Notice("EasyLink could not complete the search. Please try again.");
			console.error("EasyLink Search Error:", error);
		} finally {
			clearTimeout(noticeTimeout);
			if (notice) (notice as Notice).hide();
			this.isSearching = false;
		}
	}
}

// --- 최적화된 검색 엔진 ---
class SearchEngine {
	constructor(private app: App, private settings: EasyLinkSettings, private stopwords: Set<string>) { }

	async performSearch(searchTerms: Set<string>): Promise<SearchResult[]> {
		const searchResults: SearchResult[] = [];
		const files = this.app.vault.getMarkdownFiles();
		const currentFile = this.app.workspace.getActiveFile();
		const foldersToIgnore = this.settings.foldersToIgnore.map(normalizePath);
		const queryTermsArray = Array.from(searchTerms);

		for (const file of files) {
			if (!this.settings.searchCurrentFile && currentFile && file.path === currentFile.path) continue;
			if (foldersToIgnore.some(folder => file.path.startsWith(`${folder}/`))) continue;

			const fileCache = this.app.metadataCache.getFileCache(file);

			const processContent = (text: string, type: SearchResult["type"], linkTarget: string, originalMarkdown: string, position?: Pos, block?: SearchBlock) => {
				const contentWords = new Set(
					tokenize(text).filter(word => !this.stopwords.has(word))
				);
				let matchCount = 0;
				for (const term of queryTermsArray) {
					if (contentWords.has(term)) matchCount++;
				}
				if (matchCount > 0) {
					searchResults.push({
						file,
						content: originalMarkdown,
						score: matchCount / searchTerms.size,
						type,
						linkTarget,
						position,
						block,
					});
				}
			};

			processContent(file.basename, "file", "", file.basename);
			if (!fileCache) continue;

			if (fileCache.headings) {
				for (const h of fileCache.headings) {
					processContent(h.heading, "heading", h.heading, "#".repeat(h.level) + " " + h.heading);
				}
			}

			if (fileCache.sections?.length) {
				let content: string;
				try {
					content = await this.app.vault.cachedRead(file);
				} catch (error) {
					console.warn("EasyLink could not read a note:", file.path, error);
					continue;
				}
				for (const paragraph of getSearchParagraphs(content, fileCache)) {
					// Score the whole paragraph, but link to its best matching native block.
					// Equal matches keep source order so the target is deterministic.
					let target = paragraph.targets[0];
					let bestMatchCount = -1;
					for (const candidate of paragraph.targets) {
						const words = new Set(tokenize(candidate.content));
						const matchCount = queryTermsArray.filter(term => words.has(term)).length;
						if (matchCount > bestMatchCount) {
							target = candidate;
							bestMatchCount = matchCount;
						}
					}
					processContent(paragraph.content, "block", target.id ? `^${target.id}` : "", paragraph.content, paragraph.position, target);
				}
			}
		}

		searchResults.sort((a, b) => b.score - a.score);
		const seen = new Set<string>();
		const unique: SearchResult[] = [];
		for (const r of searchResults) {
			const key = `${r.file.path}::${r.type}::${r.position?.start.offset ?? r.linkTarget}`;
			if (!seen.has(key)) {
				seen.add(key);
				unique.push(r);
			}
		}
		return unique;
	}
}

// --- 검색창 모달 ---
class AdvancedResultModal extends FuzzySuggestModal<SearchResult> {
	private highlightRegex: RegExp | null = null;
	private showHeadersOnly: boolean;
	private allResults: SearchResult[];

	constructor(
		app: App,
		private plugin: EasyLinkPlugin,
		results: SearchResult[],
		private editor: Editor,
		private originalSelection: string,
		private queryWords: Set<string>
	) {
		super(app);
		this.showHeadersOnly = plugin.settings.headersOnlyByDefault;
		this.allResults = results;
		if (this.queryWords.size > 0) {
			this.highlightRegex = new RegExp(`(${Array.from(this.queryWords).map(w => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`, "gi");
		}
	}

	onOpen() {
		super.onOpen();
		this.modalEl.addClass("easylink-preview-modal");

		// 헤더 전용 토글 버튼 추가
		const inputContainer = this.modalEl.querySelector(".prompt-input-container");
		if (inputContainer) {
			inputContainer.addClass("has-toggle");
			const toggleContainer = inputContainer.createDiv({ cls: "easylink-toggle-container" });
			toggleContainer.createSpan({ text: "Headers only", cls: "easylink-toggle-label" });

			const label = toggleContainer.createEl("label", { cls: "easylink-toggle-switch" });
			const input = label.createEl("input", { type: "checkbox" });
			input.checked = this.showHeadersOnly;
			input.setAttribute("aria-label", "Headers only");
			label.createSpan({ cls: "easylink-slider" });

			input.addEventListener("change", (e) => {
				this.showHeadersOnly = (e.target as HTMLInputElement).checked;
				this.inputEl.dispatchEvent(new Event("input", { bubbles: true }));
			});
		}

		const hintEl = this.modalEl.createDiv({ cls: "easylink-shortcut-hint" });
		hintEl.innerHTML = "Press <b>↵ Enter</b> to insert link, or <b>Ctrl/Cmd + ↵ Enter</b> to open in a new tab.";

		this.scope.register(["Mod"], "Enter", () => {
			// @ts-ignore
			const selectedIndex = this.chooser.selectedItem;
			const item = this.getSuggestions(this.inputEl.value)[selectedIndex]?.item;
			if (item) { void this.openNoteInNewTab(item); this.close(); }
			return false;
		});
	}

	getItems(): SearchResult[] {
		const results = this.showHeadersOnly
			? this.allResults.filter(r => r.type === "heading")
			: this.allResults;
		return results.slice(0, this.plugin.settings.maxResults);
	}

	getItemText(item: SearchResult): string { return `${item.file.basename} ${item.content}`; }

	renderSuggestion(match: FuzzyMatch<SearchResult>, el: HTMLElement): void {
		el.empty();
		el.addClass("easylink-result-item");

		const headerEl = el.createDiv({ cls: "easylink-result-header" });
		const titleEl = headerEl.createDiv({ cls: "easylink-result-title" });

		// H/P 타입 배지 추가
		const badge = titleEl.createSpan({ cls: "easylink-type-badge" });
		let badgeText = match.item.type === "file" ? "File" : "P";
		if (match.item.type === "heading") {
			const levelMatch = match.item.content.match(/^(#+)\s/);
			badgeText = levelMatch ? `H${levelMatch[1].length}` : "H";
		}
		badge.setText(badgeText);
		badge.addClass(match.item.type === "heading" ? "type-heading" : "type-block");

		if (match.item.file.parent && !match.item.file.parent.isRoot()) {
			titleEl.createSpan({ text: match.item.file.parent.name + " / ", cls: "easylink-folder-path" });
		}
		titleEl.createSpan({ text: match.item.file.basename, cls: "easylink-file-name" });

		const scoreBadge = headerEl.createSpan({ text: `${(match.item.score * 100).toFixed(0)}%`, cls: "easylink-result-score" });
		if (match.item.score >= 0.9) scoreBadge.addClass("score-high");
		else if (match.item.score >= 0.7) scoreBadge.addClass("score-medium");
		else if (match.item.score < 0.5) scoreBadge.addClass("score-low");

		let contentToRender = match.item.content;
		if (this.highlightRegex) contentToRender = contentToRender.replace(this.highlightRegex, "<mark>$1</mark>");

		const previewEl = el.createDiv({ cls: "easylink-result-preview" });
		MarkdownRenderer.render(this.app, contentToRender, previewEl, match.item.file.path, this.plugin);
	}

	async onChooseItem(item: SearchResult, evt: MouseEvent | KeyboardEvent): Promise<void> {
		if (evt.ctrlKey || evt.metaKey) await this.openNoteInNewTab(item);
		else await this.insertLink(item);
	}

	private generateBlockId(content: string): string {
		let id: string;
		do {
			id = Math.random().toString(36).substring(2, 10);
		} while (content.includes(`^${id}`));
		return id;
	}

	private getBlockInsertion(content: string, item: SearchResult): { offset: number; existingId?: string } {
		if (!item.block) {
			throw new Error("The search result has changed. Run the search again before inserting a link.");
		}
		return getBlockInsertion(content, item.block);
	}

	private async ensureAndGetBlockId(item: SearchResult): Promise<string> {
		if (item.linkTarget?.startsWith("^")) return item.linkTarget;
		const activeEditor = this.app.workspace.getActiveFile()?.path === item.file.path
			? this.app.workspace.activeEditor?.editor : null;
		if (activeEditor) {
			const content = activeEditor.getValue();
			const insertion = this.getBlockInsertion(content, item);
			if (insertion.existingId) return `^${insertion.existingId}`;
			const id = this.generateBlockId(content);
			activeEditor.replaceRange(blockIdText(content, id, item.block?.standaloneId ?? false), activeEditor.offsetToPos(insertion.offset));
			return `^${id}`;
		}
		let id = "";
		await this.app.vault.process(item.file, (content) => {
			const insertion = this.getBlockInsertion(content, item);
			id = insertion.existingId ?? this.generateBlockId(content);
			return insertion.existingId
				? content
				: content.slice(0, insertion.offset) + blockIdText(content, id, item.block?.standaloneId ?? false) + content.slice(insertion.offset);
		});
		return `^${id}`;
	}

	private async buildLinkPath(item: SearchResult): Promise<string> {
		const filePath = this.app.metadataCache.fileToLinktext(item.file, "", true);
		let linkTarget = item.linkTarget;
		if (item.type === "block" && !linkTarget) linkTarget = await this.ensureAndGetBlockId(item);
		return linkTarget ? `${filePath}#${linkTarget}` : filePath;
	}

	async insertLink(item: SearchResult) {
		try {
			this.checkSelection();
			const linkPath = await this.buildLinkPath(item);
			this.checkSelection();
			this.editor.replaceSelection(`[[${linkPath}|${this.originalSelection}]]`);
			new Notice(`Link to "${item.file.basename}" inserted.`);
		} catch (error) {
			new Notice(error instanceof Error ? error.message : "Could not insert the link.");
			console.error("EasyLink insert error:", error);
		}
	}

	private checkSelection() {
		if (this.editor.getSelection() !== this.originalSelection) {
			throw new Error("The selected text has changed. Run the search again before inserting a link.");
		}
	}

	async openNoteInNewTab(item: SearchResult) {
		try {
			const filePath = this.app.metadataCache.fileToLinktext(item.file, "", true);
			const linkPath = item.linkTarget ? `${filePath}#${item.linkTarget}` : filePath;
			await this.app.workspace.openLinkText(linkPath, item.file.path, true);
			new Notice(`Opened "${item.file.basename}" in a new tab.`);
		} catch (error) {
			new Notice(`Could not open "${item.file.basename}".`);
			console.error("EasyLink open error:", error);
		}
	}
}

// --- 설정 탭 ---
class EasyLinkSettingTab extends PluginSettingTab {
	constructor(app: App, private plugin: EasyLinkPlugin) { super(app, plugin); }

	display(): void {
		const { containerEl } = this;
		containerEl.empty();
		new Setting(containerEl).setHeading().setName("General");
		new Setting(containerEl).setName("Headers only by default").setDesc("Start each search with only heading results. You can change the filter in the search window.")
			.addToggle((t) => t.setValue(this.plugin.settings.headersOnlyByDefault).onChange(async (v) => { this.plugin.settings.headersOnlyByDefault = v; await this.plugin.saveSettings(); }));
		new Setting(containerEl).setName("Include current file in search").setDesc("If enabled, the currently active file will also be included in the search results.")
			.addToggle((t) => t.setValue(this.plugin.settings.searchCurrentFile).onChange(async (v) => { this.plugin.settings.searchCurrentFile = v; await this.plugin.saveSettings(); }));
		new Setting(containerEl).setName("Folders to ignore").setDesc('Prevent search in specific folders. Enter one folder path per line.')
			.addTextArea((t) => t.setPlaceholder("Templates/\nAttachments/").setValue(this.plugin.settings.foldersToIgnore.join("\n")).onChange(async (v) => { this.plugin.settings.foldersToIgnore = v.split("\n").map(p => p.trim()).filter(p => p.length > 0); await this.plugin.saveSettings(); }));
		new Setting(containerEl).setName("Maximum results").setDesc("The maximum number of results to display.")
			.addSlider((s) => s.setLimits(5, 100, 5).setValue(this.plugin.settings.maxResults).setDynamicTooltip().onChange(async (v) => { this.plugin.settings.maxResults = v; await this.plugin.saveSettings(); }));
		new Setting(containerEl).setName("Minimum score threshold").setDesc("Filter out results below this score.")
			.addSlider((s) => s.setLimits(0, 100, 1).setValue(this.plugin.settings.minScore * 100).setDynamicTooltip().onChange(async (v) => { this.plugin.settings.minScore = v / 100; await this.plugin.saveSettings(); }));
		new Setting(containerEl).setHeading().setName("Keyword Search");
		new Setting(containerEl).setName("Use default stopwords").setDesc("If enabled, common words will be ignored.")
			.addToggle((t) => t.setValue(this.plugin.settings.useDefaultStopwords).onChange(async (v) => { this.plugin.settings.useDefaultStopwords = v; await this.plugin.saveSettings(); }));
		new Setting(containerEl).setName("Custom stopwords").setDesc("Add your own words to ignore.")
			.addTextArea((t) => t.setPlaceholder("word1\nword2").setValue(this.plugin.settings.customStopwords.join("\n")).onChange(async (v) => { this.plugin.settings.customStopwords = v.split("\n").map(p => p.trim()).filter(p => p.length > 0); await this.plugin.saveSettings(); }));
		new Setting(containerEl).setHeading().setName("Support");
		new Setting(containerEl).setDesc("If you find EasyLink useful, please consider supporting its development!")
			.addButton((b) => { b.setButtonText("Sponsor on GitHub ❤️").onClick(() => window.open("https://github.com/sponsors/isitwho", "_blank")); b.buttonEl.addClass("easylink-github-sponsor-button"); })
			.addButton((b) => { b.setButtonText("Buy Me a Coffee ☕").onClick(() => window.open("https://buymeacoffee.com/isitwho", "_blank")); b.buttonEl.addClass("easylink-bmac-button"); });
	}
}
