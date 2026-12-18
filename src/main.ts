import { App, MarkdownView, Menu, Plugin, PluginSettingTab, Setting, TAbstractFile, TFile, Workspace, getLinkpath } from "obsidian";
import { DEFAULT_EXTENSIONS, embedLinktext, isWatchedExtension, parseExtensions, refreshedSrc } from "./match.ts";
import { findPhoto, notePhotos, pagingKey, photoKey, viewerCall, type Photo } from "./photos.ts";

// Core's link menu (Open in new tab, Copy path, Reveal in Finder…). Not in the public API, so it is optional.
type LinkMenuWorkspace = Workspace & {
	handleLinkContextMenu?: (menu: Menu, linktext: string, sourcePath: string) => boolean;
};

// The parts of core used to open its photo viewer from Live Preview. None is in the public API, so each is checked
// before use, and without them a click does what it always did.
interface EditorCm {
	state: { values?: unknown[] };
	posAtDOM(node: Node): number;
}
interface ImageManager {
	showImage(widget: { getImageEl?: () => HTMLElement | null }): void;
}
interface PreviewRenderer {
	handleMediaClick?: (this: unknown, evt: unknown, img: unknown) => void;
}

interface EmbeddedImage {
	file: TFile;
	linktext: string;
	sourcePath: string;
}

interface ImageRefreshSettings {
	extensions: string[];
	themeZoomOff: boolean;
	photoPaging: boolean;
}

// The theme fix is opt-in: it only matters with Minimal-style themes, and it changes how the theme behaves.
const DEFAULT_SETTINGS: ImageRefreshSettings = { extensions: DEFAULT_EXTENSIONS, themeZoomOff: false, photoPaging: true };

// The off switch of the hold-to-zoom feature in the Minimal theme and themes that copy it (Border).
// Since Obsidian 1.14 wraps each image in .image-wrapper, that feature shrinks the picture to 0×0 while the
// mouse button is held, so the click lands on the empty embed: clicks on the image and on its zoom and </>
// buttons do nothing. Obsidian 1.14 has its own zoom (click the image, then click again or use the zoom button).
const THEME_ZOOM_OFF = "zoom-off";

export default class ImageRefreshPlugin extends Plugin {
	settings: ImageRefreshSettings = DEFAULT_SETTINGS;

	async onload() {
		this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
		this.addSettingTab(new ImageRefreshSettingTab(this.app, this));

		// "create" as well as "modify": some writers replace a file by renaming a temp copy over it.
		this.registerEvent(this.app.vault.on("modify", (file) => this.refresh(file)));
		this.registerEvent(this.app.vault.on("create", (file) => this.refresh(file)));

		// Each window: the right-click menu, the photo viewer, and the theme's hold-to-zoom switched off.
		this.setUpDocument(document);
		this.app.workspace.onLayoutReady(() => this.documents().forEach((doc) => this.setUpDocument(doc)));
		this.registerEvent(this.app.workspace.on("window-open", (_win, win) => this.setUpDocument(win.document)));
		this.register(() => this.zoomOffDocs.forEach((doc) => doc.body.removeClass(THEME_ZOOM_OFF)));

		this.app.workspace.onLayoutReady(() => this.widenEditorViewer());
		this.registerEvent(this.app.workspace.on("layout-change", () => this.widenEditorViewer()));
	}

	private setUpDocs = new WeakSet<Document>();
	// Windows where this plugin added the class, so unloading never removes one that a theme setting added.
	private zoomOffDocs = new Set<Document>();

	setUpDocument(doc: Document) {
		if (this.setUpDocs.has(doc)) return;
		this.setUpDocs.add(doc);
		this.listenForContextMenu(doc);
		this.listenForPhotos(doc);
		this.applyThemeZoomOff(doc);
	}

	applyThemeZoomOff(doc: Document) {
		if (this.settings.themeZoomOff && !doc.body.hasClass(THEME_ZOOM_OFF)) {
			doc.body.addClass(THEME_ZOOM_OFF);
			this.zoomOffDocs.add(doc);
		} else if (!this.settings.themeZoomOff && this.zoomOffDocs.has(doc)) {
			doc.body.removeClass(THEME_ZOOM_OFF);
			this.zoomOffDocs.delete(doc);
		}
	}

	// Capture phase, so it runs before the editor's own handler, which would show the text-editing menu.
	listenForContextMenu(doc: Document) {
		this.registerDomEvent(
			doc,
			"contextmenu",
			(evt: MouseEvent) => {
				const menu = this.imageMenu(evt.target);
				if (!menu) return;
				evt.preventDefault();
				evt.stopPropagation();
				menu.showAtMouseEvent(evt);
			},
			{ capture: true },
		);
	}

	// The menu for a right-click target, or null when it is not an embedded vault image (the normal menu then shows).
	imageMenu(target: EventTarget | null): Menu | null {
		const image = this.embeddedImage(target);
		if (!image) return null;
		const menu = new Menu();
		const workspace = this.app.workspace as LinkMenuWorkspace;
		if (typeof workspace.handleLinkContextMenu === "function") {
			workspace.handleLinkContextMenu(menu, image.linktext, image.sourcePath);
		} else {
			this.app.workspace.trigger("file-menu", menu, image.file, "image-context-menu");
		}
		return menu;
	}

	embeddedImage(target: EventTarget | null): EmbeddedImage | null {
		const el = target as HTMLElement | null;
		if (!el || typeof el.closest !== "function") return null;
		// Anywhere in the embed, not just the <img>: the resize corner and the hover toolbar sit on top of the picture.
		const embed = el.closest<HTMLElement>(".internal-embed[src]");
		if (!embed || !embed.querySelector("img") || !embed.closest(".markdown-source-view, .markdown-preview-view")) return null;
		const linktext = embedLinktext(embed.getAttribute("src"));
		if (!linktext) return null;
		const sourcePath = this.sourcePathOf(embed);
		const file = this.app.metadataCache.getFirstLinkpathDest(getLinkpath(linktext), sourcePath);
		if (!file || !isWatchedExtension(file.extension, this.settings.extensions)) return null;
		return { file, linktext, sourcePath };
	}

	// The note whose view holds the element; the active note for hover popovers and other non-leaf views.
	sourcePathOf(el: HTMLElement): string {
		return this.viewOf(el)?.file?.path ?? this.app.workspace.getActiveFile()?.path ?? "";
	}

	viewOf(el: HTMLElement): MarkdownView | null {
		return this.markdownViews().find((view) => view.containerEl.contains(el)) ?? null;
	}

	markdownViews(): MarkdownView[] {
		const views: MarkdownView[] = [];
		this.app.workspace.iterateAllLeaves((leaf) => {
			if (leaf.view instanceof MarkdownView) views.push(leaf.view);
		});
		return views;
	}

	listenForPhotos(doc: Document) {
		// Live Preview has no viewer for a photo in a table: a click there only edits the cell. The click is cancelled but
		// not stopped, because the table waits for a cancelled click to leave the cell alone, as it does for a link.
		this.registerDomEvent(
			doc,
			"click",
			(evt: MouseEvent) => {
				this.widenEditorViewer();
				const plain = evt.button === 0 && !evt.metaKey && !evt.ctrlKey && !evt.altKey && !evt.shiftKey;
				const img = plain && !evt.defaultPrevented ? this.tablePhoto(evt.target) : null;
				if (img && this.openPhotos(img)) evt.preventDefault();
			},
			{ capture: true },
		);
		// ↑ and ↓ in the open viewer, in any view.
		this.registerDomEvent(
			doc,
			"keydown",
			(evt: KeyboardEvent) => {
				const key = pagingKey(evt.key);
				const viewer = key && this.settings.photoPaging ? (evt.target as HTMLElement).closest?.(".lightbox") : null;
				if (!key || !viewer || evt.metaKey || evt.ctrlKey || evt.altKey || evt.shiftKey) return;
				evt.preventDefault();
				evt.stopPropagation();
				viewer.dispatchEvent(new KeyboardEvent("keydown", { key, cancelable: true }));
			},
			{ capture: true },
		);
	}

	// The clicked photo when it is in a Live Preview table and not a link, else null.
	tablePhoto(target: EventTarget | null): HTMLImageElement | null {
		const el = target as HTMLElement | null;
		if (el?.tagName !== "IMG" || !el.closest(".is-live-preview .cm-table-widget") || el.closest("a")) return null;
		return el as HTMLImageElement;
	}

	// Opens core's viewer on this photo with every photo of its note, or returns false and leaves things as they were.
	// The list comes from the note, not the page: the editor draws only the part of a long note near the screen.
	openPhotos(img: HTMLImageElement): boolean {
		if (!this.settings.photoPaging) return false;
		try {
			const view = this.viewOf(img);
			const cm = (view?.editor as unknown as { cm?: EditorCm } | undefined)?.cm;
			const open = (view?.previewMode as unknown as { renderer?: PreviewRenderer } | undefined)?.renderer?.handleMediaClick;
			const block = img.closest(".cm-table-widget") ?? img.closest(".image-embed");
			if (!view?.file || !cm || !block || typeof open !== "function") return false;

			const photos = this.photosOf(view.file, view.editor.getValue());
			const index = findPhoto(photos, img.src, cm.posAtDOM(block), this.twinsBefore(img, block));
			if (index < 0) return false;

			const wasFocused = view.contentEl.contains(img.ownerDocument.activeElement);
			const call = viewerCall(
				photos,
				index,
				() => img.getBoundingClientRect(),
				() => wasFocused && view.editor.focus(),
			);
			open.call(call.owner, null, call.clicked);
			return !!activeDocument.querySelector(".lightbox");
		} catch (error) {
			console.debug("Image Refresh: could not open the photo viewer", error);
			return false;
		}
	}

	photosOf(file: TFile, text: string): Photo[] {
		const cache = this.app.metadataCache.getFileCache(file);
		const embeds = (cache?.embeds ?? []).map(({ link, displayText, position }) => ({ link, displayText, offset: position.start.offset }));
		const undrawn = (cache?.sections ?? []).filter(({ type }) => ["code", "comment", "html", "math", "yaml"].includes(type));
		return notePhotos(
			text,
			embeds,
			undrawn.map(({ position }) => [position.start.offset, position.end.offset]),
			(link) => {
				const image = this.app.metadataCache.getFirstLinkpathDest(getLinkpath(link), file.path);
				if (!image || !isWatchedExtension(image.extension, this.settings.extensions)) return null;
				return { url: this.app.vault.getResourcePath(image), name: image.name };
			},
		);
	}

	// How many times the same picture is drawn in this table before the clicked one. The cell being edited keeps a
	// hidden copy of its content, which does not count.
	twinsBefore(img: HTMLImageElement, block: Element): number {
		const key = photoKey(img.src);
		const twins = Array.from(block.querySelectorAll("img")).filter(
			(el) => photoKey(el.src) === key && el.closest<HTMLElement>(".table-cell-wrapper")?.style.display !== "none",
		);
		return Math.max(twins.indexOf(img), 0);
	}

	private editorViewerWidened = false;

	// For a photo in the text, core opens its viewer from the zoom button, a click on the selected photo and Space, all
	// through `showImage`, which leaves out the photos in tables. This makes it open the note's full list instead.
	// The method is on a shared prototype, so one open editor is enough to change it for all of them.
	widenEditorViewer() {
		if (this.editorViewerWidened) return;
		for (const view of this.markdownViews()) {
			const values = (view.editor as unknown as { cm?: EditorCm }).cm?.state.values ?? [];
			const manager = values.find((value) => typeof (value as ImageManager | null)?.showImage === "function");
			if (!manager) continue;
			const proto = Object.getPrototypeOf(manager) as ImageManager;
			const original = proto.showImage;
			const openPhotos = this.openPhotos.bind(this);
			const widened: ImageManager["showImage"] = function (this: ImageManager, widget) {
				const img = widget.getImageEl?.();
				if (!img || !openPhotos(img as HTMLImageElement)) original.call(this, widget);
			};
			proto.showImage = widened;
			this.register(() => {
				if (proto.showImage === widened) proto.showImage = original;
			});
			this.editorViewerWidened = true;
			return;
		}
	}

	refresh(file: TAbstractFile): number {
		if (!(file instanceof TFile) || !isWatchedExtension(file.extension, this.settings.extensions)) return 0;
		const fresh = this.app.vault.getResourcePath(file);
		const stamp = Date.now();
		let count = 0;
		for (const doc of this.documents()) {
			doc.querySelectorAll("img").forEach((img) => {
				const src = refreshedSrc(img.getAttribute("src") ?? "", fresh, stamp);
				if (src) {
					img.setAttribute("src", src);
					count++;
				}
			});
		}
		return count;
	}

	// The main window plus any pop-out windows.
	documents(): Set<Document> {
		const docs = new Set<Document>([document]);
		this.app.workspace.iterateAllLeaves((leaf) => docs.add(leaf.view.containerEl.ownerDocument));
		return docs;
	}

	async saveSettings() {
		await this.saveData(this.settings);
	}
}

class ImageRefreshSettingTab extends PluginSettingTab {
	plugin: ImageRefreshPlugin;

	constructor(app: App, plugin: ImageRefreshPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	display(): void {
		this.containerEl.empty();
		new Setting(this.containerEl)
			.setName("Image extensions")
			.setDesc("Comma-separated. An embedded file with one of these extensions is redrawn when it changes on disk, and a right-click on it opens its file menu.")
			.addText((text) =>
				text
					.setPlaceholder(DEFAULT_EXTENSIONS.join(", "))
					.setValue(this.plugin.settings.extensions.join(", "))
					.onChange(async (value) => {
						const parsed = parseExtensions(value);
						this.plugin.settings.extensions = parsed.length ? parsed : DEFAULT_EXTENSIONS;
						await this.plugin.saveSettings();
					}),
			);
		new Setting(this.containerEl)
			.setName("Page through all the photos in a note")
			.setDesc(
				"In Live Preview, a click on a photo in a table opens Obsidian's photo viewer, and the viewer goes through every photo in the note, tables included. In both views, the up and down arrow keys page as well as left and right.",
			)
			.addToggle((toggle) =>
				toggle.setValue(this.plugin.settings.photoPaging).onChange(async (value) => {
					this.plugin.settings.photoPaging = value;
					await this.plugin.saveSettings();
				}),
			);
		new Setting(this.containerEl)
			.setName("Turn off the theme's hold-to-zoom")
			.setDesc(
				"Adds the theme's own 'zoom-off' switch (Minimal, Border). In Obsidian 1.14 that theme feature shrinks an image to nothing while the mouse is held, so clicks on the image and its zoom and </> buttons do nothing.",
			)
			.addToggle((toggle) =>
				toggle.setValue(this.plugin.settings.themeZoomOff).onChange(async (value) => {
					this.plugin.settings.themeZoomOff = value;
					await this.plugin.saveSettings();
					this.plugin.documents().forEach((doc) => this.plugin.applyThemeZoomOff(doc));
				}),
			);
	}
}
