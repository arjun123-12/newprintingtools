# Template restoration review

## Follow-up on the supplied Magnific failure

The public template ending in d8e4 was subsequently available via a read-only request. Two image layers each stored the same temporary provider URL in all three source fields. Both production proxy requests returned 400. Both direct downloads returned 200 with PNG bytes and an octet-stream header. The upstream reason for the different HTTP statuses remains unknown.

- Preserved the two exact unmodified PNGs in backend/resources/template-assets/magnific. Include both files in the release. DesignerController serves these copies for their exact provider paths and resolves legacy first-party storage links against storage disks.
- imageUrl.ts tries the CORS-capable Magnific download directly and validates the PNG signature before conversion. The proxy remains a fallback. Designer.tsx replaces temporary references with stored upload URLs during a successful save. backgroundRemoval.ts now uses the Laravel persistence endpoint for new removals.
- Tested the public template snapshot in local Chrome with the provider blocked, the recovered PNGs and simulated uploads and saves. Both images and 16 of 16 top-level layers restored. Opening caused no write. The saved fixture contained no Magnific links. No live template was edited.
- The expanded Laravel regression suite passed 11 tests and 91 assertions. TypeScript passed. Other templates whose provider bytes and stored copies are both missing still require recovery from an original file or backup.

## Scope and release status

Local changes only. No deployment, VPS migration commands, bucket policy edits, production database writes, object deletions, data migrations or URL rewrites were performed. Laravel regression writes used the testing database with transaction rollback and isolated storage. Browser integration tests used simulated API responses.

## Workflow and confirmed failure mechanisms

1. The template form creates a draft and opens /design?mode=admin-template. Template cards open /admin/designer with a template ID. Both render Designer in admin-template mode. The first route can fetch the template twice to resolve the product, whereas the second route has an additional design_assets permission check. Both use the templates permission for Laravel access. No role changes were made.
2. The editor serializes editable Fabric objects with custom properties, uploads embedded image sources, sanitizes front and back JSON and sends artwork configuration and print settings to the design-templates update endpoint. Laravel stores JSON arrays and exposes canvas_json and its template_json alias. The metadata form previously sent its own copy of canvas JSON when launching Studio. That allowed stale content to replace a newer employee save before Studio even opened.
3. Admin initialization preferred product dimensions and initialized a white background. The old full-load path cleared the artwork early, then treated failed JSON as an alternative object-list format, potentially returning successfully with no objects. The template-loaded change event could then queue autosave.
4. In Chrome, Fabric 7.4.0 resolved a two-object load with only one object when an image was corrupt. Its canvas deserializer maps background to backgroundColor, so a legacy backgroundColor-only fixture restored as undefined. Waiting for the promise alone did not detect either problem.
5. The configured CDN could be selected twice as both direct URL and proxy fallback. Absolute Laravel storage URLs could take the remote HTTP path instead of the migration-aware disk lookup. Temporary signed links could expire before review.

## Storage evidence and limits

- The configured database had 12 templates, no image references in the inspected canvas fields and only one standard background field. The specific live employee template and its historical versions were unavailable. The reproduced defects explain the symptoms but cannot establish the history of an individual live record.
- Read-only checks on the configured public designer/photos and private designer/canvas-images prefixes each returned three entries in a limited listing. One image per prefix returned HEAD 200 and ranged GET 206. Neither response included Access-Control-Allow-Origin for the storefront origin. These samples show a direct browser-read risk. They do not establish that every asset is present or that the CDN behaves identically for every origin.
- GetBucketCors returned AccessDenied for both buckets. Actual policy contents remain unverified. No bucket changes were attempted. A freshly generated 60-second provider URL passed the application signature verifier. Expiry, absent files and tampering were exercised on test fixtures.
- Old links signed with rotated credentials or pointing to unsupported hosts, missing files or inaccessible keys can still fail. The intended outcome is a blocked save with a visible error. This patch cannot reconstruct images or colours already missing from every stored version.

## Changed files

| File | Change |
| --- | --- |
| frontend/src/components/admin/templates/templateForm/TemplateForm.tsx | Existing-template metadata updates omit artwork JSON. Draft creation still includes it. |
| frontend/src/components/designer/Designer.tsx | Normalize legacy layer arrays, preserve saved print settings, validate inactive sides, gate saves while opening or after failure, show review errors, retain additional pages. |
| frontend/src/components/designer/canvas/CanvasManager.ts | Resolve sources and nested image paints, stage and verify before replacement, cancel superseded restores, avoid clearing on JSON failure, protect history restores. |
| frontend/src/components/designer/canvas/templateRestore.ts | Normalize background aliases, stage Fabric objects, check layers, groups, clip paths, images and paints, and transfer validated objects in order. |
| frontend/src/components/designer/controls/ArtworkPreviewModal.tsx | Prepare non-active pages through the same asset resolver and identify failed previews. |
| frontend/src/components/designer/utils/canvasThumbnail.ts | Validate thumbnail and print-preview loads, including background-only pages. |
| frontend/src/components/designer/utils/resizeEngine.ts | Reject partial Fabric loads before serializing resized content. |
| frontend/src/utils/imageUrl.ts | Route local paths through the disk-aware proxy, provide a real CDN fallback, reject unreadable images in strict mode and request protected signed-image recovery. |
| backend/routes/api.php | Add a throttled POST route under existing template permissions. |
| backend/app/Http/Controllers/Api/V1/Admin/DesignTemplates/DesignTemplateController.php | Recover referenced signed image keys after checking template membership, original signature, allowed paths and MIME type. Stream the image without exposing a new public URL. |
| backend/tests/Feature/TemplateRestoreTest.php | Staff/admin create, retrieve, metadata edit, canvas edit, storage fallback, missing file, expired signature and unauthorized access tests. |
| frontend/scripts/test-template-restore.cjs | Offline browser pixel comparison and corrupt-object rejection checks. |

## Regression results

- Laravel TemplateRestoreTest and AdminTemplateWorkflowTest passed together with 8 tests and 57 assertions. R2 reads were simulated in those tests. Use only a dedicated testing database and isolated Laravel storage for reruns.
- The Next.js editor ran in headless Chrome with mocked authentication, storage and API responses. A legacy localhost image and legacy background colour loaded on the employee route. No PUT occurred on opening. Employee save, administrator reopen, admin object movement and save, and employee reopen passed. The stored 90 by 55 mm dimensions overrode a 148 by 210 mm product. Rectangle, image, textbox order, image opacity and angle, front background image and back colour were checked. Corrupt inactive page and missing image cases blocked writes, including a keyboard save attempt.
- The offline Fabric script compared rendered PNGs before and after restoration with a grouped image, flip, rotation, opacity, shape, text, and background image and colour. They matched. Broken nested image, background, clip path and unknown layer all failed without changing the live canvas.
- Frontend TypeScript no-emit check and git diff whitespace check passed. Windows reported line-ending conversion warnings. A full production build and live production edit were not performed.

## Release verification

Deploy the matching backend and frontend together through the normal release process after review. No schema or migration change is needed. Verify with a disposable copy of a known affected design, one unmigrated image and one migrated image. Check both sides, compare against the employee reference and inspect the network log for unexpected writes on opening. Confirm the new route is available under existing admin permissions. Keep any failed original untouched. Compare against an existing backup or prior version if the stored JSON itself is already incomplete.
