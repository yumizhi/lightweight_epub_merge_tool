# How EPUB Toolkit works

## Local processing and task lifetime

React provides the workspace. A Web Worker receives the selected `File` objects, parses books, and produces downloads. No book content is uploaded or persisted. The PWA caches application assets, including the emitted Worker bundle; language and theme preferences are the only application data kept in local storage.

The Worker has one active request. Metadata analysis runs sequentially through the file queue. Processing messages carry a request ID and actual source/resource counts. Cancellation terminates the Worker, rejects its pending request, and invalidates the workspace generation. A subsequent request starts a fresh Worker. Old progress and results cannot replace newer state. Worker load, message decoding, and message submission failures clear the active request as well.

The Worker returns immutable `Blob` results. Structured cloning a Blob shares its backing storage, avoiding a complete output ArrayBuffer transfer and a second Blob construction on the main thread. Download URLs are revoked when results change or the workspace closes. Editing an output setting invalidates the old result.

## Workspace state and interaction

React holds three small session records for Merge, Split and Inspect. Each record owns its selected Files, parsed summaries, results and error. Switching tabs changes only the selected mode. Settings belong to Merge; editing inputs clears that session’s old output immediately and shows a request to process again. Clear only removes the current session. A page reload clears all book state.

There is still one Worker and one active task. A task carries its originating mode, so switching tabs cannot send a completion into another workspace. Other tabs can be reviewed during a task; competing processing or input changes wait until completion or cancellation. A visible task banner provides cancellation and a link back to the originating mode.

Analysis returns the existing Inspect report, including parsed navigation and manifest paths. The Merge preview uses that navigation, adding a volume level or flattening linked entries by the same rules as the navigation writer. It never reparses EPUB documents on the main thread. Inspect reuses the parsed report. Split uses the existing merge record’s source list to preview recoverable books before reconstruction. Navigation branches and path lists mount on demand in batches of 24, rather than creating thousands of hidden DOM nodes.

The dnd-kit React sortable integration provides pointer, touch and keyboard sensors, optimistic list placement, focus restoration and localized announcements. Drop commits its initial/final indexes directly to the same order used by preview and merge. Escape keeps the original order and result. Arrow controls and automatic sorting update the same array. Motion animates those idle layout changes with a spring; dnd-kit owns transforms during dragging. Short motion tokens live in `web/src/lib/motion.ts`, and reduced motion disables spatial animation and drop transitions. Results become usable as soon as the Worker resolves.

Result actions create a File backed by the output Blob for Inspect or Split, without a ZIP serialization or download/upload round trip. Sessions retain only the inputs/results they still expose. A URL set comparison revokes removed downloads without touching saved results in another tab. Packing-download URLs are short-lived and also cleaned up on unmount. Keeping a Blob as another tab’s source intentionally keeps its bytes available even after the original result URL is revoked.

## Analysis and execution

The processing path is:

`File → ZIP metadata → OPF/navigation → resource plan → binary pooling → reference checks/rewrites → ZIP entries → Blob → download`

`readBookSummary` keeps its public result shape. Internally, book summaries only include the OPF and navigation data. Each open archive has a single central-directory index used to locate members. Web and Node Blob readers read the ZIP directory and requested entries by range. The Worker retains metadata and indexes for files in the workspace and releases them when those files are removed. It does not retain decoded resource data between operations.

Merge assigns output paths per volume and resolves binary pooling before checking document links. Each image or plain font is hashed once. Browser Blob merges use Web Crypto when available, and the Node CLI supplies native SHA-256. The synchronous core and Blob APIs use the same merge rules. Automatic ordering can use an unambiguous filename key without parsing that book in a separate pass. A single input does not need an order key.

Unchanged documents keep their original bytes. When links change, the merge record stores edits by reference position so several original links can share one pooled destination without becoming indistinguishable during split. Legacy records still use their existing reverse map. Record validation checks the fields and referenced ZIP members before split publishes results.

Split reads one resource at a time and reconstructs one volume at a time. Asynchronous split supports cancellation between batches of entries. The browser keeps output Blobs available for download. Both CLIs write volumes to temporary files and publish each complete result. The Node CLI sends ZIP chunks directly to the file writer. Python reads only the resources needed for each operation with the standard library.

## ZIP implementation and memory limits

The application uses fflate for Deflate and ZIP output. The reader indexes input ZIP entries without inflating them. The first output member is the uncompressed `mimetype` file with no extra field. Common compressed images and WOFF2 are stored, and text and other resources use Deflate. Already compressed EPUBs in a split-results ZIP are also stored.

The reader can handle ZIP64 offsets. fflate output uses classic ZIP limits. The browser still needs Blob backing storage for files it offers for download, and an individual resource is decoded in memory. Node writes output chunks as they are produced and does not accumulate all split volumes.

The current writer stores or compresses the provided member bytes.

## Paths and document references

A ZIP member name is a literal archive path. OPF `href`, navigation links and the container's `full-path` are URI references. URI paths are percent-decoded once when resolving an archive member and encoded when written as links. The merge record's `opf_path` is already a literal archive path and is not decoded again.

Every source gets its own `vN/` directory. The resource plan maps original archive paths to output and pooled destinations; manifest links and generated navigation use that mapping. Relative links are calculated from the file containing the reference, not from the OPF directory. Fragments and query strings survive. External and data URLs remain unchanged and are never fetched.

Reference handling covers URI-bearing XHTML/XML attributes, `srcset`, SVG links and URL-valued presentation attributes, inline styles, stylesheet `url(...)` and quoted `@import`. Quoted tag text, comments, CDATA and script contents are not treated as markup. CSS strings and comments are skipped before URL tokens are examined. CSS escapes are decoded for resolution. This is targeted reference rewriting, not a general HTML/CSS transformation system.

## Navigation and reconstruction metadata

The spine determines reading order. EPUB 2 NCX and EPUB 3 navigation are resolved relative to their own locations. Ordered XML parsing preserves mixed text in labels. Nested links and non-link section headings are retained. Volume mode adds a book level; flat mode keeps linked entries at one level and omits non-link grouping labels. Repeated titles are allowed.

Output packages are EPUB 3. The collection takes the first volume's language and page progression direction, combines creators and spine attributes, and uses the first declared cover. EPUB 2 cover declarations are normalized to `cover-image`. Each reconstructed volume restores its original OPF location, identifier, title, creators, language, publisher, description, rights, date, subjects, page progression direction and spine `linear`/`properties` attributes.

These fields live in optional `package_metadata` in the existing `epub-merge-tool/v1` record. Optional `reference_edits` supplements the original replacement map with edits by occurrence. Resource paths, reading order and TOC retain their existing meaning. Older records without the field are still readable. Older readers can ignore it. Unknown metadata extensions, package signatures, arbitrary chapter splitting and byte-for-byte ZIP reconstruction are outside the reconstruction contract.

The supported scope is reflowable EPUB 2/3. Encryption/obfuscation, fixed-layout packages and media overlays are rejected with a useful error rather than producing an incomplete package. Filenames with spaces are supported.

## CLI and release packaging

Node and the browser share the TypeScript core. The Node CLI opens file-backed Blobs for range reads and streams output chunks to disk. The Python CLI uses the standard library and reads the same merge record format.

The manual release-package workflow builds a Python wheel and source archive, an installable Node tarball, and the Pages web build. The Node tarball includes TypeScript declarations and the core runtime dependencies. Packaging does not publish a GitHub Release or deploy Pages.
