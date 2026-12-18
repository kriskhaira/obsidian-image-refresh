import assert from "node:assert/strict";
import { embedPhotos, findPhoto, notePhotos, pagingKey, photoKey, viewerCall, webPhotos, type Photo } from "../src/photos.ts";

const vault = "app://16f4/Users/k/Notes/Friends/Jane%20Doe";
const files: Record<string, { url: string; name: string }> = {
	"IMG_0001.jpg": { url: `${vault}/IMG_0001.jpg?1700`, name: "IMG_0001.jpg" },
	"Trips/IMG_0002.jpg": { url: `${vault}/Trips/IMG_0002.jpg?1700`, name: "IMG_0002.jpg" },
	"icon.png": { url: `${vault}/icon.png?1700`, name: "icon.png" },
};
const resolve = (link: string) => files[link] ?? null;

// Embeds become photos named by their caption, or by the file when there is none. A width is not a caption, with or
// without the backslash a table needs before its pipe. Embedded notes and missing files are left out.
assert.deepEqual(
	embedPhotos(
		[
			{ link: "IMG_0001.jpg", displayText: "220", offset: 10 },
			{ link: "Trips/IMG_0002.jpg", displayText: "Trips/IMG_0002.jpg", offset: 20 },
			{ link: "IMG_0001.jpg", displayText: "At the beach\\|300x200", offset: 30 },
			{ link: "Some note", offset: 40 },
			{ link: "gone.jpg", offset: 50 },
		],
		resolve,
	),
	[
		{ url: files["IMG_0001.jpg"].url, name: "IMG_0001.jpg", offset: 10 },
		{ url: files["Trips/IMG_0002.jpg"].url, name: "IMG_0002.jpg", offset: 20 },
		{ url: files["IMG_0001.jpg"].url, name: "At the beach", offset: 30 },
	],
);

// An image shown at icon size is not a photo; a small avatar is.
assert.equal(embedPhotos([{ link: "icon.png", displayText: "24", offset: 0 }], resolve).length, 0);
assert.equal(embedPhotos([{ link: "icon.png", displayText: "40", offset: 0 }], resolve).length, 1);

// Web images come from the text: with a caption and width, in brackets, with a title, and inside a table.
const web = (text: string, skip: [number, number][] = []) => webPhotos(text, skip).map((p) => [p.url, p.name, p.offset]);
assert.deepEqual(web("a ![Cat|300](https://example.com/cat.jpg) b"), [["https://example.com/cat.jpg", "Cat", 2]]);
assert.deepEqual(web('![](https://example.com/a_(1).jpg?w=2 "Title")'), [["https://example.com/a_(1).jpg?w=2", "a_(1).jpg", 0]]);
assert.deepEqual(web("| ![Dog\\|90](<https://example.com/dog.png>) |"), [["https://example.com/dog.png", "Dog", 2]]);
// Emoji, icon-sized images and embedded videos or posts are not photos.
assert.deepEqual(web("![:wave:](https://a.example.com/production-standard-emoji-assets/wave.png)"), []);
assert.deepEqual(web("![x|16](https://example.com/favicon.ico)"), []);
assert.deepEqual(web("![](https://www.youtube.com/watch?v=abc) ![](https://youtu.be/abc) ![](https://x.com/a/status/1)"), []);
assert.equal(web("![](https://i.ytimg.com/vi/abc/hqdefault.jpg)").length, 1);
// Code shows the text, not the picture.
assert.deepEqual(web("`![](https://example.com/a.jpg)`"), []);
assert.deepEqual(web("![](https://example.com/a.jpg)", [[0, 30]]), []);
// Local and broken addresses are the embeds' business, or nobody's.
assert.deepEqual(web("![](photo.jpg) ![](https://)"), []);

// Both kinds, in the order of the note.
assert.deepEqual(
	notePhotos("![](https://example.com/a.jpg) ![[IMG_0001.jpg]] ![](https://example.com/b.jpg)", [{ link: "IMG_0001.jpg", offset: 31 }], [], resolve).map((p) => p.name),
	["a.jpg", "IMG_0001.jpg", "b.jpg"],
);

// The same file matches whatever its stamp or encoding; web images differ by their query.
assert.equal(photoKey(`${vault}/IMG_0001.jpg?1700`), photoKey("app://16f4/Users/k/Notes/Friends/Jane Doe/IMG_0001.jpg?1900"));
assert.notEqual(photoKey("https://example.com/i?id=1"), photoKey("https://example.com/i?id=2"));
assert.equal(photoKey("https://example.com"), photoKey("https://example.com/"));

// A photo used twice is found by its place: an avatar at the top, then the same file twice in a table at 100.
const at = (url: string, offset: number): Photo => ({ url, name: "", offset });
const one = files["IMG_0001.jpg"].url;
const two = files["Trips/IMG_0002.jpg"].url;
const list = [at(one, 5), at(two, 110), at(one, 120), at(one, 130)];
assert.equal(findPhoto(list, one, 5, 0), 0);
assert.equal(findPhoto(list, one, 100, 0), 2);
assert.equal(findPhoto(list, one, 100, 1), 3);
assert.equal(findPhoto(list, two, 100, 0), 1);
// Unsaved edits can shift the offsets: the right photo still opens.
assert.equal(findPhoto(list, two, 115, 0), 1);
assert.equal(findPhoto(list, files["icon.png"].url, 0, 0), -1);

// ↑ ↓ are the viewer's ← →; every other key is left to the viewer.
assert.equal(pagingKey("ArrowUp"), "ArrowLeft");
assert.equal(pagingKey("ArrowDown"), "ArrowRight");
for (const key of ["ArrowLeft", "ArrowRight", "Escape", "=", "a", "toString"]) assert.equal(pagingKey(key), null);

// The viewer call, against a copy of what core's handleMediaClick does with it (Obsidian 1.15.1).
function coreHandler(this: any, _evt: unknown, target: any) {
	if (!target.instanceOf("HTMLImageElement")) return;
	const media: unknown[] = [];
	let index = -1;
	for (const section of this.sections) {
		for (const img of section.el.findAll("img")) {
			media.push({ url: img.src, alt: img.alt, title: img.title });
			if (target === img) index = media.length - 1;
		}
	}
	opened = { media, index, rect: target.getBoundingClientRect(), close: () => target.focus() };
}
let opened: any = null;
let focused = 0;
const call = viewerCall([at(two, 1), { url: one, name: "Beach", offset: 2 }], 1, () => "rect" as any, () => focused++);
coreHandler.call(call.owner, null, call.clicked);
assert.equal(opened.index, 1);
assert.deepEqual(opened.media, [
	{ url: two, alt: "", title: "" },
	{ url: one, alt: "Beach", title: "" },
]);
assert.equal(opened.rect, "rect");
opened.close();
assert.equal(focused, 1);

console.log("photos tests passed");
