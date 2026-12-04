# Compatibility with existing approved scripts

The worker runs the unchanged `Versiegelungsgrad-nach-RNK`, Corona `Anzahl-kumuliert` and Corona `Anzahl-kumuliert_Alterskohorten` example scripts using the existing digest checks and the bridge for reading Data Management with the user's credentials.

## Running the original RNK script

The RNK script's unused `fs` import resolves to an inert object in the worker. It exposes no filesystem methods. Any property access throws an error and invalidates private-result provenance tracking in the parent process. Even if the script catches the error, it cannot persist a private result. Both `fs` and `node:fs` resolve to the same object. Other filesystem modules remain prohibited.

The worker does not sanitize or rewrite scripts before execution. Previously uploaded, unchanged scripts therefore require neither a new upload nor a new digest. Their actual SHA-256 must still be explicitly approved for the same script ID in `PE_ALLOWED_SCRIPT_DIGESTS`. Private target bindings also check the script ID and digest. Changing any bytes requires new explicit approval. The following SHA-256 digests identify the repository files tested with this version. They do not automatically authorize uploaded content.

- RNK: `0c84ef3bc4a522a55951b78b55ec5a240f15bc21d66e3dc52189b4c672f5cc0d`
- Anzahl-kumuliert: `a167b60d9e8b5e32cf0a9b23aa88f42328276424e2ea05906a823bdfd87cfa47`
- Alterskohorten: `90915172ea60c5fb107b73ed440ed50a0bb695ccb78b62dd08a901fd2161cc98`

## Reading georesources without a date filter as the current user

The axios read bridge also accepts the exact path `/georesources/(resourceId)/allFeatures` on the configured GET source. In the worker, `KOMMONITOR_DATA_MANAGEMENT_URL`, used by the existing Corona scripts, points to the same source as `KOMMONITOR_DATA_MANAGEMENT_URL_GET`. The worker receives neither the parent's CRUD address nor credentials. The parent reads Data Management with the current user's bearer token, subject to the existing URL, query, origin and redirect restrictions. Export paths and arbitrary subpaths are prohibited.

The response is captured as a FeatureCollection. Provenance tracking includes every feature delivered to the script with its actual record ID and validity bounds, even if the script later filters it out. Multiple validity records for the same feature ID remain separate contributions. The existing `UNDATED` mode uses null for both `date` and `geometryDate` and an empty `valueTimes` for georesources. Open-ended validity bounds remain null. The worker does not synthesize a date.

The service revalidates the sources in the current user's context before persisting a result and again when the job is retrieved. Revoked access, removed features, replaced records or changed validity bounds block the result. Additional grants preserve the contributions originally used.

## Test coverage

The tests load the three original maintainer example files into the existing worker without modification. Synthetic RNK polygons produce 30 percent. Synthetic Corona points produce two cumulative cases and one case in the age cohort. The tests validate private PUT provenance against the existing shared schemas. Further tests cover revoked access and removed records, multiple validity records, isolation between actors, digest checks, additional grants, prohibited URL subpaths and filesystem access errors caught by a script.
