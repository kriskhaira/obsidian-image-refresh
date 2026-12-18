// The photos of a note, in reading order, and the call that opens Obsidian's own photo viewer on them.
// Pure helpers, kept free of the Obsidian API so they can be tested with plain Node.
import { resourceKey } from "./match.ts";

export interface Photo {
	url: string;
	// What the viewer shows as the title: the caption, or the file name.
	name: string;
	// Where it sits in the note's text.
	offset: number;
}

export interface EmbedLink {
	link: string;
	displayText?: string;
	offset: number;
}

export type ResolveImage = (link: string) => { url: string; name: string } | null;

// An image shown at this width or less is an icon, not a photo.
const ICON_WIDTH = 32;

const WEB_IMAGE = /!\[([^\]\n]*)\]\(\s*<?(https?:\/\/(?:[^\s()<>]|\([^\s()<>]*\))+)>?(?:\s+["'(][^\n]*?["')])?\s*\)/gi;
// Obsidian turns these addresses into a video or a post, not a picture.
const WEB_EMBED = /^https?:\/\/(?:www\.|m\.|mobile\.)?(?:youtube\.com|youtu\.be|twitter\.com|x\.com)\//i;
const EMOJI = /^:[^:\s]+:$/;

// "Caption|300" → caption and width. A table writes the pipe as "\|".
function parseLabel(label: string): { caption: string; width: number } {
	const parts = label.split("|").map((part) => part.replace(/\\$/, "").trim());
	const size = /^(\d+)(?:x\d+)?$/.exec(parts[parts.length - 1]);
	if (size) parts.pop();
	return { caption: parts.join("|"), width: size ? Number(size[1]) : Infinity };
}

export function embedPhotos(embeds: EmbedLink[], resolve: ResolveImage): Photo[] {
	const photos: Photo[] = [];
	for (const { link, displayText, offset } of embeds) {
		const image = resolve(link);
		const { caption, width } = parseLabel(displayText ?? "");
		if (!image || width <= ICON_WIDTH) continue;
		photos.push({ url: image.url, name: caption && caption !== link ? caption : image.name, offset });
	}
	return photos;
}

// Obsidian's index lists a note's embedded files but not its web images, so these are read from the text.
// `skip` holds the ranges where Markdown is not drawn (code, comments, properties).
export function webPhotos(text: string, skip: [number, number][]): Photo[] {
	const drawn = text.replace(/(`+)[^`\n]+\1/g, (code) => " ".repeat(code.length));
	const photos: Photo[] = [];
	for (const match of drawn.matchAll(WEB_IMAGE)) {
		const [, label, url] = match;
		const offset = match.index;
		const { caption, width } = parseLabel(label);
		if (width <= ICON_WIDTH || EMOJI.test(caption) || WEB_EMBED.test(url) || !URL.canParse(url)) continue;
		if (skip.some(([from, to]) => offset >= from && offset < to)) continue;
		photos.push({ url, name: caption || resourceKey(url).split("/").pop() || url, offset });
	}
	return photos;
}

export function notePhotos(text: string, embeds: EmbedLink[], skip: [number, number][], resolve: ResolveImage): Photo[] {
	return [...embedPhotos(embeds, resolve), ...webPhotos(text, skip)].sort((a, b) => a.offset - b.offset);
}

// What makes two image addresses the same picture: the path for a vault file, the whole address for a web image.
export function photoKey(url: string): string {
	return /^https?:/i.test(url) && URL.canParse(url) ? new URL(url).href : resourceKey(url);
}

// The position of the clicked photo in the list, or -1. The same file can be in a note twice, so it is the `nth`
// one with that address from `from` on, the start of the table or embed that was clicked.
export function findPhoto(photos: Photo[], url: string, from: number, nth: number): number {
	const key = photoKey(url);
	const same = photos.flatMap((photo, i) => (photoKey(photo.url) === key ? [i] : []));
	const here = same.filter((i) => photos[i].offset >= from);
	return here[nth] ?? same[0] ?? -1;
}

// Obsidian's viewer pages with ← and → only.
export function pagingKey(key: string): string | null {
	if (key === "ArrowUp") return "ArrowLeft";
	if (key === "ArrowDown") return "ArrowRight";
	return null;
}

// Reading view opens the viewer with `handleMediaClick(evt, img)`, which lists every img under `this.sections[].el`.
// This builds a stand-in `this` and img, so the same viewer opens on a list of our own.
// `rect` is where the clicked photo sits on screen (the viewer grows out of it); `focus` runs when the viewer closes.
export function viewerCall(photos: Photo[], index: number, rect: () => DOMRect, focus: () => void) {
	const images = photos.map((photo) => ({ src: photo.url, alt: photo.name, title: "" }));
	const clicked = Object.assign(images[index], { instanceOf: () => true, getBoundingClientRect: rect, focus });
	return { owner: { sections: [{ el: { findAll: () => images } }] }, clicked };
}
