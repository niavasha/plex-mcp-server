# Changelog

All notable changes to this project will be documented in this file.

## [2.2.0](https://github.com/niavasha/plex-mcp-server/compare/v2.1.0...v2.2.0) (2026-12-28)


### Added

* **trakt:** device sign-in tools, HTTP guard, no tokens in output ([b8bd4aa](https://github.com/niavasha/plex-mcp-server/commit/b8bd4aaf29ab888735eb61470fbdf7257591f52e))
* **trakt:** device-code sign-in runner ([5b993e6](https://github.com/niavasha/plex-mcp-server/commit/5b993e60f9dc18b43d83e9ef0a6abc632ed6fd4c))
* **trakt:** device-code sign-in without the client secret ([0779bca](https://github.com/niavasha/plex-mcp-server/commit/0779bca8d4047ed03f39627026144d59bee13c63))
* **trakt:** single-flight refresh on auth.trakt.tv without the client secret ([f1e4cde](https://github.com/niavasha/plex-mcp-server/commit/f1e4cded026d83f4e60484d6a6ee6f7476a7c0fe))
* **trakt:** token store and process-wide token holder ([30cd586](https://github.com/niavasha/plex-mcp-server/commit/30cd5862d0b7f54d1b7ed9a5721c7f95c5fe0f36))


### Fixed

* **deps:** bump @modelcontextprotocol/sdk ([#275](https://github.com/niavasha/plex-mcp-server/issues/275)) ([c94e8b6](https://github.com/niavasha/plex-mcp-server/commit/c94e8b6d668d4cbe769fbd11441a3e7f4423262a))
* **deps:** bump axios ([#268](https://github.com/niavasha/plex-mcp-server/issues/268)) ([2ef3729](https://github.com/niavasha/plex-mcp-server/commit/2ef3729269884f6d2b1ab4402356a7c49f199a61))
* **deps:** bump hono from 4.13.19 to 4.13.28 ([#279](https://github.com/niavasha/plex-mcp-server/issues/279)) ([318a6c1](https://github.com/niavasha/plex-mcp-server/commit/318a6c1f6d25c79811f2deeac64af4b6f9447e1d))
* **package:** publish only compiled output, and check the folder before every publish ([69dcb4a](https://github.com/niavasha/plex-mcp-server/commit/69dcb4ae094ff82094b5725a198192851bdd0548))
* **package:** publish only compiled output, and check the folder before every publish ([9b34166](https://github.com/niavasha/plex-mcp-server/commit/9b34166767530f0c38153972e0fca60a500853aa))
* **trakt:** final-review fixes for device sign-in ([c0cb821](https://github.com/niavasha/plex-mcp-server/commit/c0cb8217f6b1ef476eee45c9dd64dbeed5ec6d93))
* **trakt:** keep request waits normal; only the sign-in loop's wait is unref'd ([9777e8f](https://github.com/niavasha/plex-mcp-server/commit/9777e8f3fad90bff438ca02797709bac23e38e4d))
* **trakt:** read every page of the watched lists and stop trakt_sync_from_trakt crashing on shows ([cfca051](https://github.com/niavasha/plex-mcp-server/commit/cfca051898b381c48780ab78cd4b308d91c66e0f))
* **trakt:** read every page of the watched lists and stop trakt_sync_from_trakt crashing on shows ([72b4f56](https://github.com/niavasha/plex-mcp-server/commit/72b4f5698c124acf85c399e5ce4916753c1275e2))


### Documentation

* design for Trakt device-code sign-in without the client secret ([bc60803](https://github.com/niavasha/plex-mcp-server/commit/bc60803ea66611d9210afb803e548406666d172c))
* design updates from review ([75a16d7](https://github.com/niavasha/plex-mcp-server/commit/75a16d78ca2789cb57e36e28d19d7b73f6c3574d))
* record the token-reuse probe result (no lock file needed) ([1959a04](https://github.com/niavasha/plex-mcp-server/commit/1959a04a1e43744b0a50413ba2e3803fcbd31d4d))
* sign-out steps, Docker volume and token-file trust ([a9d9a2a](https://github.com/niavasha/plex-mcp-server/commit/a9d9a2ada4982cb5a2a65f198b32e964778ac81e))
* Trakt device sign-in replaces the client secret ([d7e58aa](https://github.com/niavasha/plex-mcp-server/commit/d7e58aa9fadc9c57313b9c0a9295c84ab076677d))

## [2.1.0](https://github.com/niavasha/plex-mcp-server/compare/v2.0.0...v2.1.0) (2026-12-05)


### Added

* **plex:** add Discover titles directly to the account watchlist ([f74a6de](https://github.com/niavasha/plex-mcp-server/commit/f74a6de55a6f6d15405436b49704262840b600c0)), closes [#237](https://github.com/niavasha/plex-mcp-server/issues/237)


### Fixed

* answer a cancelled request so its batch and session can finish ([6939d81](https://github.com/niavasha/plex-mcp-server/commit/6939d81ec2702673d02ac3b6fb731cf8fd3767dc))
* **deps:** bump cross-spawn to 7.1.2 ([847df49](https://github.com/niavasha/plex-mcp-server/commit/847df49b76279b9e76907a848dc5650c747f979b))
* **deps:** bump cross-spawn to 7.1.2 ([3ca5791](https://github.com/niavasha/plex-mcp-server/commit/3ca57910acd76e907efdaa046c37eec73f9b811b))
* **export:** cap the number of published files per HTTP session ([60107d1](https://github.com/niavasha/plex-mcp-server/commit/60107d10fa7d41d45d93daa6022dd5f58396c961))
* **export:** clamp a declared lifetime too large for a safe integer ([74dfd15](https://github.com/niavasha/plex-mcp-server/commit/74dfd15afcdf2c4f6e1c3bf10745394b692d9c21))
* **export:** clamp the export lifetime and cap the heartbeat interval ([2906244](https://github.com/niavasha/plex-mcp-server/commit/29062446cfe45333be23641c8283f7676786486d)), closes [#258](https://github.com/niavasha/plex-mcp-server/issues/258)
* **export:** keep files still being written from being swept ([ee21abd](https://github.com/niavasha/plex-mcp-server/commit/ee21abdf9ed46d74454677c511621123a897828c))
* **export:** stop the export heartbeat after its first real error ([0d0c159](https://github.com/niavasha/plex-mcp-server/commit/0d0c159c154bc27e007bdf0d57fa4b8776e77c61))
* **export:** sweep other servers' exports by their own lifetime ([5d5fe41](https://github.com/niavasha/plex-mcp-server/commit/5d5fe410f461dfb32eb979cea6d80e65fb265464))
* log a client-chosen request id as an argument, without line breaks ([3a6df7a](https://github.com/niavasha/plex-mcp-server/commit/3a6df7a6393fc1a87a5e6254152658bce40164ff))
* **plex:** report unread libraries in watch history and ranking results ([b0ee786](https://github.com/niavasha/plex-mcp-server/commit/b0ee7861a0b8a06a827ab2445ff7c33b570f8aa0)), closes [#240](https://github.com/niavasha/plex-mcp-server/issues/240)
* **plex:** resolve photo and album types for metadata tag edits ([2dc46a9](https://github.com/niavasha/plex-mcp-server/commit/2dc46a98d91beddc3f1e466e56551e9d1c3cdc1b))
* **transport:** scope HTTP cancellation and preserve replies during close ([2405827](https://github.com/niavasha/plex-mcp-server/commit/240582751dfa1bef6e5b0f5f2fec53ff7944995e)), closes [#256](https://github.com/niavasha/plex-mcp-server/issues/256) [#259](https://github.com/niavasha/plex-mcp-server/issues/259)


### Documentation

* credit Tomasz Majer for HTTP transport and export contributions ([53a4a64](https://github.com/niavasha/plex-mcp-server/commit/53a4a64e5c35ad63c32bad6c9b93f8d3179d53ae))
* stop promising the deprecated binaries go away in v2.0.0 ([da5e944](https://github.com/niavasha/plex-mcp-server/commit/da5e94400c21cbbdc8391e52bf296537ee0150ca))
* stop promising the deprecated binaries go away in v2.0.0 ([d8572b4](https://github.com/niavasha/plex-mcp-server/commit/d8572b4aaea014700c957ee8dbcf6fb1161128e4))

## [2.0.0](https://github.com/niavasha/plex-mcp-server/compare/v1.9.3...v2.0.0) (2026-11-30)


### ⚠ BREAKING CHANGES

* with --transport http the server now accepts connections from the same machine only. To accept connections from other machines, set MCP_HOST (or pass --host) to the address to listen on, for example 0.0.0.0. The Docker image still listens on every container interface, so publish its port on 127.0.0.1 or put an authenticating proxy in front.

### Added

* **plex:** cap a session's exports at PLEX_EXPORT_MAX_BYTES, 256 KiB by default ([f2d1bef](https://github.com/niavasha/plex-mcp-server/commit/f2d1befcb4f8f4ff23be4f26148eab156b19597d)), closes [#246](https://github.com/niavasha/plex-mcp-server/issues/246)
* **plex:** make the export page timeout configurable with PLEX_EXPORT_TIMEOUT_SECONDS ([3cb4a8a](https://github.com/niavasha/plex-mcp-server/commit/3cb4a8a090b355204b25b90110ca6f1f44777439))
* **plex:** remove exports older than PLEX_EXPORT_MAX_AGE_SECONDS, 7 days by default, including those left by a killed process ([daf9c53](https://github.com/niavasha/plex-mcp-server/commit/daf9c53ba7db64b84a356aebb2f342b7393eb951)), closes [#246](https://github.com/niavasha/plex-mcp-server/issues/246)
* **plex:** time out Plex requests after PLEX_API_TIMEOUT_SECONDS, 120 by default ([224842c](https://github.com/niavasha/plex-mcp-server/commit/224842c8034df1fe0e87cffc7ebb5196c1307fbb))


### Fixed

* **http:** keep a session alive while one of its requests runs ([5322fbc](https://github.com/niavasha/plex-mcp-server/commit/5322fbc46c55957d909b4e0f99157348e34785f1)), closes [#246](https://github.com/niavasha/plex-mcp-server/issues/246)
* listen on 127.0.0.1 by default over HTTP ([4ea9341](https://github.com/niavasha/plex-mcp-server/commit/4ea934191ca7733cb22dcf9e9cd527f13e8c50e9))
* move resource links into the result for every tool ([7b1756a](https://github.com/niavasha/plex-mcp-server/commit/7b1756a409112f1e405e3ecfe13d2a04cc45b030)), closes [#246](https://github.com/niavasha/plex-mcp-server/issues/246)
* **plex:** accept a userId sent as a number, and an empty one as none ([d57e0f7](https://github.com/niavasha/plex-mcp-server/commit/d57e0f7dff4669a00724f65c9d26f3c6b13f8046))
* **plex:** address review of export limits ([0555325](https://github.com/niavasha/plex-mcp-server/commit/0555325f21a6c72a07d5d1a27e1cb4a4897204bb))
* **plex:** build per-user recommendations from the user's own watch state ([c1fb759](https://github.com/niavasha/plex-mcp-server/commit/c1fb759f34bc86d8714173de090f5091909e0b0f))
* **plex:** give each export a random 32-character file name ([d6ce761](https://github.com/niavasha/plex-mcp-server/commit/d6ce761e909802149e34934688294a1eac36362b)), closes [#246](https://github.com/niavasha/plex-mcp-server/issues/246)
* **plex:** keep the server's file paths out of export errors sent over HTTP ([86f5124](https://github.com/niavasha/plex-mcp-server/commit/86f51246f083a9f31a4d79c0fda301a338b1a6df))
* **plex:** leave no export directory behind when a session closes during reserve() ([ffe75e3](https://github.com/niavasha/plex-mcp-server/commit/ffe75e38b73c669e82eccd2eae0993213dc99641))
* **plex:** read the watch history fallback as the requested user ([95c65bd](https://github.com/niavasha/plex-mcp-server/commit/95c65bd676c53247ffa4699817fa025274422292)), closes [#247](https://github.com/niavasha/plex-mcp-server/issues/247)
* **plex:** report the real cause when a library export fails ([0432b1b](https://github.com/niavasha/plex-mcp-server/commit/0432b1b7365959777b61f913cea1ec1b0bcdd5a0)), closes [#246](https://github.com/niavasha/plex-mcp-server/issues/246)
* **plex:** say a failed plex.tv lookup failed, not that the token is not the owner's ([c2434fa](https://github.com/niavasha/plex-mcp-server/commit/c2434faf102be4577d3e7f260c1e0ea0feb49dd4))
* **plex:** stop a cancelled export, aborting the page in flight ([92ad0c6](https://github.com/niavasha/plex-mcp-server/commit/92ad0c6f23bc2a82848c0e941230cfa14ce08f16))
* **plex:** time out the plex.tv lookup of a server's users ([7a4e655](https://github.com/niavasha/plex-mcp-server/commit/7a4e65541c837b928cfcc94ef452ea57d01b2197))
* **plex:** wait for each export sweep to finish before scheduling the next ([fdab205](https://github.com/niavasha/plex-mcp-server/commit/fdab2052aa26216742b60e5f980301d6bebf689f))
* send resource links only to clients on protocol 2025-06-18 or later ([2ed484f](https://github.com/niavasha/plex-mcp-server/commit/2ed484f62827ee5c8dc97fe9b52d466c24a59997)), closes [#246](https://github.com/niavasha/plex-mcp-server/issues/246)
* start the server once from the deprecated binaries ([48f30d5](https://github.com/niavasha/plex-mcp-server/commit/48f30d58f53c7e2854f4dee02fde1491fb24be0a))
* **transport:** answer a closed session's open POSTs with 404 instead of leaving them open ([685bbae](https://github.com/niavasha/plex-mcp-server/commit/685bbae45f5b6a6c6447b2f55d555c862227e342))
* **transport:** let a session expire once its running requests are cancelled ([b5c0f37](https://github.com/niavasha/plex-mcp-server/commit/b5c0f3702baf65ec74f08c6602de48b92accc00e))


### Documentation

* note that PLEX_EXPORT_MAX_BYTES also bounds memory per resource read ([6182283](https://github.com/niavasha/plex-mcp-server/commit/6182283f204b216799df272252147f66fe82000d)), closes [#246](https://github.com/niavasha/plex-mcp-server/issues/246)
* **plex:** cite Plex's documentation for the owner account ID ([ce1cc1d](https://github.com/niavasha/plex-mcp-server/commit/ce1cc1d6afe05cd99dc90f856782be60836de7df))
* **plex:** say what really aborts a tool call's signal ([2c54f06](https://github.com/niavasha/plex-mcp-server/commit/2c54f06a06bee848cc2f6b13161388d06d0841a3))

## [1.9.3](https://github.com/niavasha/plex-mcp-server/compare/v1.9.2...v1.9.3) (2026-11-27)


### Fixed

* **plex:** fall back to library metadata when a later history page fails with nothing kept ([c6f3a3a](https://github.com/niavasha/plex-mcp-server/commit/c6f3a3a0c69a8e6e4159489363eeac13a8d1323a))
* **plex:** keep rows from earlier pages when a later page fails ([7ccde7f](https://github.com/niavasha/plex-mcp-server/commit/7ccde7f24a2057d80c47a067217545b8fe44ecda)), closes [#238](https://github.com/niavasha/plex-mcp-server/issues/238)
* remove a session's export files on idle expiry and at shutdown ([c1d788c](https://github.com/niavasha/plex-mcp-server/commit/c1d788c94c9d19d6db36c5c5b08fdcbd0811062c))
* return export_library file as an MCP resource link over HTTP ([2225229](https://github.com/niavasha/plex-mcp-server/commit/2225229252d77c0a47448f96b05017ebe9399681))

## [1.9.2](https://github.com/niavasha/plex-mcp-server/compare/v1.9.1...v1.9.2) (2026-11-19)


### Fixed

* **deps:** bump @hono/node-server from 2.1.5 to 2.1.8 ([#229](https://github.com/niavasha/plex-mcp-server/issues/229)) ([f72d703](https://github.com/niavasha/plex-mcp-server/commit/f72d70345ca36c436783e2a4d4aa8999879d3505))
* **deps:** bump hono from 4.13.13 to 4.13.19 ([#234](https://github.com/niavasha/plex-mcp-server/issues/234)) ([71a320a](https://github.com/niavasha/plex-mcp-server/commit/71a320ae4fafd11b3455c07c235b78ef5ae82686))
* **deps:** bump the production-dependencies group with 2 updates ([#232](https://github.com/niavasha/plex-mcp-server/issues/232)) ([5ee6db7](https://github.com/niavasha/plex-mcp-server/commit/5ee6db7d8f5520839bb71b202bce88a851673c0e))
* **plex:** page the recency fallbacks until enough completed views are found ([b56e518](https://github.com/niavasha/plex-mcp-server/commit/b56e51898973fd028b734a14c866bbe3e88a12b6)), closes [#227](https://github.com/niavasha/plex-mcp-server/issues/227)
* **plex:** read recency fallbacks in pages of 2 x limit ([7fd6f84](https://github.com/niavasha/plex-mcp-server/commit/7fd6f849a9a6457bb8c1e64c52563a6deffe4a8b))
* **plex:** report a partial history walk in get_watch_stats instead of the library overview ([f0a3b73](https://github.com/niavasha/plex-mcp-server/commit/f0a3b73546bba2752d51c78cc3d2d25a932fd798)), closes [#226](https://github.com/niavasha/plex-mcp-server/issues/226)
* **plex:** say why get_watch_stats fell back to the library overview ([ebd6b33](https://github.com/niavasha/plex-mcp-server/commit/ebd6b334d52a60a280aa2ea9e736e0dd55458eb2))

## [1.9.1](https://github.com/niavasha/plex-mcp-server/compare/v1.9.0...v1.9.1) (2026-11-10)


### Fixed

* **deps:** bump axios ([#221](https://github.com/niavasha/plex-mcp-server/issues/221)) ([6ce592a](https://github.com/niavasha/plex-mcp-server/commit/6ce592a6a56e52231fe9324d15dfeb413eec1dba))
* **plex:** ask each library for the whole limit in the per-library merges ([#228](https://github.com/niavasha/plex-mcp-server/issues/228)) ([0d958a8](https://github.com/niavasha/plex-mcp-server/commit/0d958a8e4c41fb1ce75a332336419e69274a9d31))
* **plex:** send X-Plex-Container-Start with every size so Plex honours the limit ([#219](https://github.com/niavasha/plex-mcp-server/issues/219)) ([79036d7](https://github.com/niavasha/plex-mcp-server/commit/79036d73a16e9f8a72adf46f4ea3f9dd3877b8cf))

## [1.9.0](https://github.com/niavasha/plex-mcp-server/compare/v1.8.2...v1.9.0) (2026-10-31)


### Added

* **plex:** report locked fields in get_editable_fields ([bae8bb7](https://github.com/niavasha/plex-mcp-server/commit/bae8bb745b07bd5eb99adf6cb0bb6b47a406eb02)), closes [#205](https://github.com/niavasha/plex-mcp-server/issues/205)


### Fixed

* **deps:** bump follow-redirects to 1.16.2 ([4388088](https://github.com/niavasha/plex-mcp-server/commit/4388088ceb9cc52182125107848365686eff851d))
* let get_recently_added list new episodes by type and library ([c1c293e](https://github.com/niavasha/plex-mcp-server/commit/c1c293e014eb3be152234bb6b0743a2d66d126c5))
* offer season in the type argument of the listing tools ([88c6e6c](https://github.com/niavasha/plex-mcp-server/commit/88c6e6cb6627c54e60c2eafb8bc6b703a1a6724b))
* **plex:** unlock a tag field when an edit empties it ([da91800](https://github.com/niavasha/plex-mcp-server/commit/da91800c05bf28301d1ca2e6c4f4b3f9198c0073)), closes [#205](https://github.com/niavasha/plex-mcp-server/issues/205)
* send the right type id for tag edits on collections and clips ([84e7528](https://github.com/niavasha/plex-mcp-server/commit/84e75281a57edbabe162963a9c7f6cd4ba1ec646))
* treat a half-specified get_recently_added as an invalid request; clamp its limit ([8658d98](https://github.com/niavasha/plex-mcp-server/commit/8658d988ab3ab69d52ce44036d21243d96ac6345))
* unlock a tag field already left empty and locked; skip removal after a failed add ([89357c8](https://github.com/niavasha/plex-mcp-server/commit/89357c8fde550bd2fb69719a76d3b7627a1a181c))

## [1.8.2](https://github.com/niavasha/plex-mcp-server/compare/v1.8.1...v1.8.2) (2026-10-29)


### Fixed

* **plex:** ask Plex for watched items so get_fully_watched returns them ([39526e3](https://github.com/niavasha/plex-mcp-server/commit/39526e3e51e4e154b6167b83508ec2dfd00ae05b))
* **plex:** correct photo and photoalbum libtype ids in smart playlists ([df711d1](https://github.com/niavasha/plex-mcp-server/commit/df711d18be9f2052c24e3e26fea9dee281c9bf45))
* **plex:** include show and season details for episodes and seasons in media tools ([24e9ee3](https://github.com/niavasha/plex-mcp-server/commit/24e9ee3b59ec8eb427124c55e2158d9747cb5363))
* **plex:** log why the watch history tools fall back to library metadata ([9595f79](https://github.com/niavasha/plex-mcp-server/commit/9595f790ce059f0eba7df91cef83c8dbbd691250))
* **plex:** read watch history as data so get_recently_watched works with toon output ([0955bbd](https://github.com/niavasha/plex-mcp-server/commit/0955bbd51a17c5f0ce195e8db857fa1e46eac4ae))
* **plex:** sort watch history by viewedAt and send the paging pair so the history endpoint works ([c0fccf7](https://github.com/niavasha/plex-mcp-server/commit/c0fccf714c87c7740d3c3026e3e600a8e92481d4))
* **plex:** throw on unknown media type instead of defaulting to movie ([10aef83](https://github.com/niavasha/plex-mcp-server/commit/10aef83dd83758a5e9f5f24d4d8bde3b9dcd7f8c))
* **plex:** treat a watched item without viewOffset as completed ([3190d22](https://github.com/niavasha/plex-mcp-server/commit/3190d22a62d7f11ddd8ede1ab984668917604e4d))
* page through watch history until enough rows match the type filter ([938b0f6](https://github.com/niavasha/plex-mcp-server/commit/938b0f68e4d5a802c6f4c3e60e9a4f4cfcb71506))

## [1.8.1](https://github.com/niavasha/plex-mcp-server/compare/v1.8.0...v1.8.1) (2026-10-29)

1.8.0 was tagged but never published to npm or ghcr.io: a moderate advisory for `@hono/node-server` (GHSA-rmxm-3fg6-px4f) appeared after its release PR passed CI, and the publish workflow's audit gate stopped it. 1.8.1 contains everything listed under 1.8.0 below, plus the fix.


### Fixed

* **deps:** bump @hono/node-server from 2.0.12 to 2.1.5 ([#206](https://github.com/niavasha/plex-mcp-server/issues/206)) ([1055e17](https://github.com/niavasha/plex-mcp-server/commit/1055e17b5b4a9b88031bce05956b2d247373f5c9))

## [1.8.0](https://github.com/niavasha/plex-mcp-server/compare/v1.7.0...v1.8.0) (2026-10-27)


### Added

* add Sonarr and Radarr tag management tools ([24ad2d6](https://github.com/niavasha/plex-mcp-server/commit/24ad2d6fc3ae64d8b1bc471a01727594d63675a9))
* include series type and tags in sonarr_get_series and radarr_get_movies ([1f258e9](https://github.com/niavasha/plex-mcp-server/commit/1f258e9f7e3c297b2326d81dfd87cb92a125c580))
* make the HTTP MCP path configurable via --path / MCP_PATH ([51f464e](https://github.com/niavasha/plex-mcp-server/commit/51f464e87840e9198276accf5ce157d5b12cafff))
* support assigning tags when adding series and movies ([df20daa](https://github.com/niavasha/plex-mcp-server/commit/df20daad652d68cc8acc173d8f3cef781a57aa02))
* support series type, cutoff-unmet search and more monitor options in sonarr_add_series ([d566535](https://github.com/niavasha/plex-mcp-server/commit/d5665359aec4495e39c273665e64b85873ec7fe1))


### Fixed

* accept a trailing slash on the MCP path and refuse non-ASCII paths ([0ccf3bd](https://github.com/niavasha/plex-mcp-server/commit/0ccf3bddc48a885ef6fedae20e74ebdd5bec8dee))
* add Radarr monitor option and drop invalid minimumAvailability value ([569ed5d](https://github.com/niavasha/plex-mcp-server/commit/569ed5dfa58a7782dbf143d3459eb1af7e5303db))
* **deps:** bump body-parser from 2.3.0 to 2.4.0 ([#192](https://github.com/niavasha/plex-mcp-server/issues/192)) ([3828ade](https://github.com/niavasha/plex-mcp-server/commit/3828ade2fc8a4bc39a45b21259607df51c3e82a1))
* **deps:** bump dotenv ([#181](https://github.com/niavasha/plex-mcp-server/issues/181)) ([3ef2aca](https://github.com/niavasha/plex-mcp-server/commit/3ef2aca9ba8d5c6e333dbe12202f768ffcc01db2))
* **deps:** bump fast-uri from 3.1.8 to 3.1.9 ([#189](https://github.com/niavasha/plex-mcp-server/issues/189)) ([0e29f28](https://github.com/niavasha/plex-mcp-server/commit/0e29f28839e197465b60912f03278e54f2aef38a))
* **deps:** bump follow-redirects from 1.16.0 to 1.16.1 ([#183](https://github.com/niavasha/plex-mcp-server/issues/183)) ([12d9214](https://github.com/niavasha/plex-mcp-server/commit/12d9214109c5797888ab599b8668fc761d4fd23b))
* **deps:** bump hono from 4.13.7 to 4.13.13 ([#182](https://github.com/niavasha/plex-mcp-server/issues/182)) ([bb85337](https://github.com/niavasha/plex-mcp-server/commit/bb85337ca39879f638fe1f044c7bf062b8aab1e1))
* **deps:** bump ip-address from 10.7.2 to 10.7.5 ([#191](https://github.com/niavasha/plex-mcp-server/issues/191)) ([c091423](https://github.com/niavasha/plex-mcp-server/commit/c091423d54c74f0fd27640766b3c98a5a529b563))
* **deps:** bump the production-dependencies group with 2 updates ([#195](https://github.com/niavasha/plex-mcp-server/issues/195)) ([27fe19b](https://github.com/niavasha/plex-mcp-server/commit/27fe19b15ca4263080596079fdb1061e60bcf50e))
* **deps:** bump zod from 3.25.64 to 4.6.7 ([#190](https://github.com/niavasha/plex-mcp-server/issues/190)) ([3e6a4ff](https://github.com/niavasha/plex-mcp-server/commit/3e6a4ff0e0700d163c727d36f0c6538bea4c9949))
* keep Sonarr/Radarr listings working without tags; clean up failed adds ([caf91fc](https://github.com/niavasha/plex-mcp-server/commit/caf91fce94da220ed18b75db7ff712af441fc419))
* only list write tools when PLEX_ENABLE_MUTATIVE_OPS is enabled ([5e00ba9](https://github.com/niavasha/plex-mcp-server/commit/5e00ba9274dfb525e5c75e47bc3ac0ccd8e02ada))
* page through Plex libraries larger than one page in Trakt sync ([2533aeb](https://github.com/niavasha/plex-mcp-server/commit/2533aebc1dcaceaeb5fd687999fb592f97998657))
* report the package version in the MCP handshake ([6ebea44](https://github.com/niavasha/plex-mcp-server/commit/6ebea44db7913de724bacb00b275351089d818e9))
* stop advertising obsolete latestSeason monitor type ([5fc5825](https://github.com/niavasha/plex-mcp-server/commit/5fc5825a6395e1226f0f062bb792342765bffdea))
* sync modern Plex agents to Trakt using Guid external ids ([696020e](https://github.com/niavasha/plex-mcp-server/commit/696020e3a7ac7d556507aff61326398441fd65b0))


### Documentation

* explain what searchForCutoffUnmetEpisodes does ([c85af29](https://github.com/niavasha/plex-mcp-server/commit/c85af294c00e2574f6707e0b996b62ba75875b66))

## [1.7.0](https://github.com/niavasha/plex-mcp-server/compare/v1.6.1...v1.7.0) (2026-10-18)


### Added

* **docker:** publish multi-arch image to ghcr.io on release ([#178](https://github.com/niavasha/plex-mcp-server/issues/178)) ([5917f0b](https://github.com/niavasha/plex-mcp-server/commit/5917f0b38d8cea70faeeb6411eaad8a5e15dcd57)), closes [#165](https://github.com/niavasha/plex-mcp-server/issues/165)


### Fixed

* **toon:** gate TOON on minified JSON for every module ([#176](https://github.com/niavasha/plex-mcp-server/issues/176)) ([394b819](https://github.com/niavasha/plex-mcp-server/commit/394b8192da23c04fae39cb5969029f1677afe754)), closes [#144](https://github.com/niavasha/plex-mcp-server/issues/144)


### Documentation

* state the TOON guarantee in characters and drop uncited savings figures ([#176](https://github.com/niavasha/plex-mcp-server/issues/176)) ([4b3f670](https://github.com/niavasha/plex-mcp-server/commit/4b3f6708efaa757c393988acd7f1027d3f7623c1))

## [1.6.1](https://github.com/niavasha/plex-mcp-server/compare/v1.6.0...v1.6.1) (2026-10-17)


### Fixed

* **deps:** bump @modelcontextprotocol/sdk ([#155](https://github.com/niavasha/plex-mcp-server/issues/155)) ([005e28d](https://github.com/niavasha/plex-mcp-server/commit/005e28dc706898f7fabf8b84ed387276e1244547))
* **deps:** bump @modelcontextprotocol/sdk ([#161](https://github.com/niavasha/plex-mcp-server/issues/161)) ([528f761](https://github.com/niavasha/plex-mcp-server/commit/528f7610a33e2a5964e53a1f322921d2a08bf885))
* **deps:** bump dotenv from 17.4.2 to 18.0.7 ([#168](https://github.com/niavasha/plex-mcp-server/issues/168)) ([0fc46ed](https://github.com/niavasha/plex-mcp-server/commit/0fc46edaeb7d86219306c3ac2916074a53de797a))
* **deps:** bump fast-uri from 3.1.7 to 3.1.8 ([#172](https://github.com/niavasha/plex-mcp-server/issues/172)) ([9f0e335](https://github.com/niavasha/plex-mcp-server/commit/9f0e33551ab8100edb262578080c61d40a4475a7))
* **deps:** bump hono from 4.13.1 to 4.13.7 ([#148](https://github.com/niavasha/plex-mcp-server/issues/148)) ([1531863](https://github.com/niavasha/plex-mcp-server/commit/1531863657add3ecaddc73d267a3217a59cd5b60))
* **deps:** bump ip-address from 10.4.0 to 10.7.2 ([#159](https://github.com/niavasha/plex-mcp-server/issues/159)) ([f561711](https://github.com/niavasha/plex-mcp-server/commit/f561711e462e562c5f3e4c76a8a8550224d6c638))
* **deps:** bump proxy-addr from 2.0.7 to 2.0.8 ([#170](https://github.com/niavasha/plex-mcp-server/issues/170)) ([cb22f48](https://github.com/niavasha/plex-mcp-server/commit/cb22f48064953203be9f939dfb60097c85f010fe))
* **deps:** bump the production-dependencies group with 2 updates ([#167](https://github.com/niavasha/plex-mcp-server/issues/167)) ([9854dd4](https://github.com/niavasha/plex-mcp-server/commit/9854dd4da18d87108804abf22a9337a6adcd3a33))


### Documentation

* note that a web-app Plex token is temporary ([#175](https://github.com/niavasha/plex-mcp-server/issues/175)) ([72c4ad5](https://github.com/niavasha/plex-mcp-server/commit/72c4ad55c2aa3cfc4960be87b3e6ea1958e7f0d2))
* update Plex token instructions to follow official Plex guide, thanks [@Shraymonks](https://github.com/Shraymonks) ([#164](https://github.com/niavasha/plex-mcp-server/issues/164)) ([44e27d3](https://github.com/niavasha/plex-mcp-server/commit/44e27d3d491c8af7ef73059b7b673e7b955afdde))

## [1.6.0](https://github.com/niavasha/plex-mcp-server/compare/v1.5.0...v1.6.0) (2026-09-03)


### Added

* add opt-in TOON output format for tool responses ([b4054af](https://github.com/niavasha/plex-mcp-server/commit/b4054af2aa2f27754f40f4f7e74dccfa587120d0))
* add opt-in TOON output format for tool responses ([afc8f78](https://github.com/niavasha/plex-mcp-server/commit/afc8f786c08fbcedee9ee49ea49e2cab1c4096c0))


### Fixed

* **deps:** bump axios in the production-dependencies group ([#138](https://github.com/niavasha/plex-mcp-server/issues/138)) ([9a5aee1](https://github.com/niavasha/plex-mcp-server/commit/9a5aee177ef2ca8b68fb5ce5b1474b1e202d63b2))
* **deps:** bump fast-uri from 3.1.5 to 3.1.7 ([#140](https://github.com/niavasha/plex-mcp-server/issues/140)) ([ab74f4b](https://github.com/niavasha/plex-mcp-server/commit/ab74f4bb297915859f1be214abf1142923203d05))
* **deps:** bump qs from 6.15.2 to 6.16.0 ([#142](https://github.com/niavasha/plex-mcp-server/issues/142)) ([afc4295](https://github.com/niavasha/plex-mcp-server/commit/afc42956cc2340d334a30dad34734ce4e812ed7f))
* **deps:** npm audit fix — fast-uri 3.1.7, qs 6.16.0 ([bf9883b](https://github.com/niavasha/plex-mcp-server/commit/bf9883b425ba3dc790dd441938d4a78c2669f0e7))

## [1.5.0](https://github.com/niavasha/plex-mcp-server/compare/v1.4.1...v1.5.0) (2026-08-20)


### Added

* add Plex media rating tool ([1f6cb40](https://github.com/niavasha/plex-mcp-server/commit/1f6cb40e4c3400b1c4c1c71dd15e96d9389c8d23))
* add Plex watch-state tools ([021b1b5](https://github.com/niavasha/plex-mcp-server/commit/021b1b524db071e8d0ccd6448817788ca5431f3b))


### Fixed

* resolve compilation and Dockerfile security warnings in CI ([8e4cf62](https://github.com/niavasha/plex-mcp-server/commit/8e4cf62823bcfe193142ca7f0e491bfbd66048ba))
* route account Watchlist through Plex Discover ([a8f6c02](https://github.com/niavasha/plex-mcp-server/commit/a8f6c02ceb9846998577adc766d10517fdb76965))


### Documentation

* add EHOSTUNREACH troubleshooting for macOS ([02b3f93](https://github.com/niavasha/plex-mcp-server/commit/02b3f93ffacb7230fa2799a24108234924e8adce))
* add Jaime Guajardo to contributors list ([e3a1756](https://github.com/niavasha/plex-mcp-server/commit/e3a17569ecfd64c98f921d106d503fe1bd635aca))

## [1.4.1](https://github.com/niavasha/plex-mcp-server/compare/v1.4.0...v1.4.1) (2026-08-08)


### Fixed

* **deps:** resolve dependency vulnerabilities ([b04e933](https://github.com/niavasha/plex-mcp-server/commit/b04e933268fc43ea56d0788314b90a910e9289bc))

## [1.4.0](https://github.com/niavasha/plex-mcp-server/compare/v1.3.1...v1.4.0) (2026-08-02)


### Added

* declare MCP tool annotations (safety hints) for all advertised tools ([dc8859b](https://github.com/niavasha/plex-mcp-server/commit/dc8859b8a171a5804f088762a46c32eeef7d4ed4))


### Fixed

* make tool annotations safe-by-default ([ded995d](https://github.com/niavasha/plex-mcp-server/commit/ded995d84110fe940dd5c805d0c6092ee3aa7a5c))

## [1.3.1](https://github.com/niavasha/plex-mcp-server/compare/v1.3.0...v1.3.1) (2026-07-30)


### Fixed

* **ci:** dispatch the publish from the tag so provenance names the right commit ([1dfe9e0](https://github.com/niavasha/plex-mcp-server/commit/1dfe9e08273c2e40ab3137cbe235d3e49a7619c2))
* **ci:** publish from publish.yml only, so npm accepts the release ([839060e](https://github.com/niavasha/plex-mcp-server/commit/839060eaa3cb118427eface3155a00254ad54a8a))


### Documentation

* dedupe the released 1.3.0 changelog ([ff65d2f](https://github.com/niavasha/plex-mcp-server/commit/ff65d2f9502aeb26971b701e690cb854a9d70f70))

## [1.3.0](https://github.com/niavasha/plex-mcp-server/compare/v1.2.0...v1.3.0) (2026-07-30)


### Added

* **get_active_sessions** — returns currently active Plex streams: who is watching what, player state and platform, session location, transcode decisions and media quality. Contributed by [@poedenon](https://github.com/poedenon) ([47e4248](https://github.com/niavasha/plex-mcp-server/commit/47e424811b3a133b65a9f05efac1f98fe50914a8))
* **Multi-session HTTP transport** — each client now gets its own server instance and transport, so concurrent MCP clients no longer fail with `400 already initialized`. Diagnosed and implemented by [@poedenon](https://github.com/poedenon) ([c6f760d](https://github.com/niavasha/plex-mcp-server/commit/c6f760db078efd96b23d1f71381b22e43f2e81b0))
* **Dockerfile** — multi-stage build running as an unprivileged user, built and boot-tested in CI ([c6f760d](https://github.com/niavasha/plex-mcp-server/commit/c6f760db078efd96b23d1f71381b22e43f2e81b0))


### Fixed

* **get_active_sessions:** read `Media` as a list. The Plex API returns it as an array, so every media field previously resolved to `undefined` while still producing a well-formed response ([b4a1780](https://github.com/niavasha/plex-mcp-server/commit/b4a1780f30873f662f407f1641e4e99e3eb1cb26))
* **transport:** bound sessions and request bodies, and repair idle expiry. An unauthenticated `POST /mcp` could previously exhaust memory, and every session was torn down 300s after creation regardless of activity ([9746691](https://github.com/niavasha/plex-mcp-server/commit/9746691d4c05af237f14262cc38b37224d22c0ed))
* **docs:** correct the stale tool count and guard it with a test ([85f9d42](https://github.com/niavasha/plex-mcp-server/commit/85f9d42f78feaab1d1fc86b8a921b6e002416236))


### Documentation

* add `get_active_sessions` to the README, plus CONTRIBUTORS.md and docs/RELEASING.md ([95b90d6](https://github.com/niavasha/plex-mcp-server/commit/95b90d6b5d92a4e7db9d83ce4eeeb3cab33211eb))


### Dependencies

* bump axios from 1.18.1 to 1.19.0 ([586d755](https://github.com/niavasha/plex-mcp-server/commit/586d755ab842e4462bf426c3c61de779676d98e3))
* bump the Docker base image from node:22-slim to node:26-slim ([186b201](https://github.com/niavasha/plex-mcp-server/commit/186b201996dfa3dbb6e2f4a0b5f6ead54cc98eb8))

## [1.2.0] — 2026-04-15

### Fixed
- **`create_playlist` returned 400 error** ([#48](https://github.com/niavasha/plex-mcp-server/issues/48)). Calling `create_playlist` without `ratingKeys` silently flipped `smart` to `true` and POSTed `/playlists` with no `uri` parameter — which Plex rejects. The tool now validates inputs up front and rejects invalid combinations with a clear `InvalidRequest` error instead of passing them through to Plex. Verified against the `python-plexapi` reference implementation, which itself raises `BadRequest` when no items are provided.
- **Multi-item playlist creation is now a single round-trip.** Previously, a playlist with N items resulted in one `/playlists` POST (seeding only the first item) plus N-1 follow-up `addToPlaylist` calls. The tool now comma-joins all rating keys into the initial `uri` parameter — matching `python-plexapi` — so an N-item playlist is created in exactly one POST.

### Added
- **Smart playlist support in `create_playlist`**. Pass `smart: true` with `librarySectionId` (required) and optionally `libtype` / `smartFilter` to create a smart playlist. The tool constructs the correct `/library/sections/{id}/all` search URI. The `smartFilter` parameter accepts a raw Plex filter query string (e.g. `genre=Drama&year>=2020&sort=titleSort:asc&limit=100`).
- `SMART_PLAYLIST_LIBTYPE_IDS` constant mapping libtypes (`movie`/`show`/`season`/`episode`/`artist`/`album`/`track`/`photo`/`photoalbum`) to their numeric IDs used inside smart playlist search URIs.
- 9 new tests covering `create_playlist` validation, URI construction, comma-joining, smart playlist modes, and mutual-exclusivity guards. Test suite: 105 tests across 8 files (was 94).

### Security
- **Bumped `follow-redirects` 1.15.11 → 1.16.0** ([GHSA-r4q5-vmmm-2653](https://github.com/advisories/GHSA-r4q5-vmmm-2653)). Moderate severity advisory — `follow-redirects` leaks custom Authorization headers to cross-domain redirect targets. Transitive dependency via `axios@1.15.0`. `npm audit` now reports 0 vulnerabilities. Clears the scheduled Security Scans workflow on `main`.

### Breaking
- `create_playlist` now **requires** `ratingKeys` (≥1) for non-smart playlists. Previously, calling it without rating keys silently flipped to (broken) smart mode; that path was never functional, so no caller can be relying on the old behaviour.
- Internal `PlexTools.createPlaylist` signature changed from positional `(title, type, ratingKeys?, smart?)` to an options object: `(title, type, { ratingKeys?, smart?, librarySectionId?, libtype?, smartFilter? })`. Only affects direct library consumers — the MCP tool schema is fully additive and backwards compatible for existing JSON-RPC callers that pass `ratingKeys`.

## [1.1.0] — 2026-04-04

### Added
- **Unified server** (`src/plex-mcp-server.ts`): single entry point exposing all 45 tools (19 Plex + 9 Trakt + 17 Arr). 54 tools with write operations enabled.
- **`get_recommendations`**: personalized movie recommendations based on watch history. Analyzes genres, directors, actors, and ratings to score unwatched films. Supports per-user profiles for multi-user Plex servers. If Trakt is configured, uses your Trakt watched history to catch movies watched outside Plex.
- Extended analytics tools (`get_fully_watched`, `get_watch_stats`, `get_user_stats`, `get_library_stats`, `get_popular_content`) now available in all server variants — previously these were only in the standalone Plex server.
- Migration guide (`docs/migration-guide.md`) for users upgrading from v1.0.x.
- Comprehensive test suite: 94 tests across 8 files covering tool registration, dispatch routing, graceful degradation, and constants validation.
- CI workflow with Node 20/22 matrix, security audit gating before publish.
- npm trusted publishing via OIDC (no stored tokens).

### Changed
- `npm start` / `npm run dev` now run the unified server instead of the Plex-only server.
- Minimum Node.js version raised from 18 to 20 (vitest 4.x requires `styleText` from `node:util`).
- Tool counts: Plex 19, Trakt 9, Arr 17, Write ops 9 = 45 base / 54 total.

### Deprecated
- `build/index.js` (standalone Plex server): use `build/plex-mcp-server.js` instead.
- `build/plex-trakt-server.js`: use `build/plex-mcp-server.js` instead.
- `build/plex-arr-server.js`: use `build/plex-mcp-server.js` instead.
- `npm run dev:trakt`, `npm run dev:arr`, `npm run start:trakt`, `npm run start:arr`: use `npm run dev` / `npm start` instead.

Old binaries still work and emit a deprecation warning. They will be removed in v2.0.0.

## [1.0.5] — 2026-04-03

### Added
- Published to npm with provenance attestation via OIDC trusted publishing.
- CI workflow (`ci.yml`) with build + test on Node 18 and 22.
- Security scanning: CodeQL, TruffleHog, license compliance, npm audit.
- Dependabot auto-merge for patch/minor updates.
- Third-party GitHub Actions pinned to commit SHAs.

## [1.0.0] — 2026-04-02

### Added
- Read-only Plex tools: `get_library_items`, `export_library`, `get_playlists`, `get_playlist_items`, `get_watchlist`, `get_editable_fields`.
- Opt-in write operations (enabled with `PLEX_ENABLE_MUTATIVE_OPS=true`): `update_metadata`, `update_metadata_from_json`, `create_playlist`, `add_to_playlist`, `remove_from_playlist`, `clear_playlist`, `delete_playlist`, `add_to_watchlist`, `remove_from_watchlist`.
- Sonarr/Radarr integration: 17 tools for managing series/movies, queues, calendars.
- Trakt.tv integration: 9 tools for OAuth, sync, search, scrobbling.
- Shared module architecture: `src/plex/`, `src/arr/`, `src/trakt/`, `src/shared/`.

### Changed
- `search_media` now supports `libraryKey`, `limit`, and `offset`.
- `export_library` enforces safe export paths, handles backpressure, removes partial files on failure.
- Server entrypoints load `.env` automatically via `dotenv/config`.
