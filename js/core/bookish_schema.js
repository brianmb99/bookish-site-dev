// bookish_schema.js — Bookish schema declaration for the Tarn SDK.
//
// This is the canonical, single source of truth for what a Bookish book
// record looks like on the wire. The Tarn SDK uses this declaration to:
//
//   - Validate every create/update synchronously (before any network or
//     crypto work) and throw TarnSchemaError on missing required fields,
//     unknown fields, type mismatches, or enum violations.
//   - Generate the typed namespace `tarn.books.*` (vanilla JS callers get
//     the runtime validation; only the autocomplete is TS-only).
//   - Publish to Arweave under Type='app-schema' / App='bookish' so a
//     future on-Arweave recovery client can decode entries without going
//     through the Tarn API.
//
// Field set mirrors public/schemas/bookish_0.3.0.json (the previous Ajv-
// based schema). Schema version is bumped from 0.3.0 → 6 (the new SDK
// uses positive integers, not semver strings).
//
// IMPORTANT: every field a Bookish entry might carry must be declared
// here. The SDK rejects unknown fields. Keep this file in lockstep with
// the BookRepository payload builder.

import { defineSchema } from '../lib/tarn/tarn-client.bundle.js';

export const bookishSchema = defineSchema({
  appId: 'bookish',
  version: 6,
  collections: {
    profiles: {
      primaryKey: 'profileId',
      fields: {
        profileId: 'string',
        displayName: 'string',
        updatedAt: 'number?',
      },
    },
    books: {
      primaryKey: 'bookId',
      fields: {
        bookId: 'string',
        title: 'string',
        author: 'string?',
        // 'print' / 'audio' are the generic values the add-book form
        // emits today (see public/index.html option values + mapFormat()
        // in app.js). 'paperback' / 'hardcover' / 'audiobook' are reserved
        // for a future fidelity bump if users ever ask for the distinction.
        // 'ebook' and 'other' work for both surfaces. Keep all six valid
        // until the form is canonicalized.
        format: { type: 'string', enum: ['print', 'paperback', 'hardcover', 'ebook', 'audiobook', 'audio', 'other'] },

        // Read-shelf metadata. dateRead is a ms-epoch number at noon UTC
        // (legacy YYYY-MM-DD strings were normalized away pre-migration).
        dateRead: 'number?',
        readingStatus: { type: 'string', enum: ['want_to_read', 'reading', 'read'], required: false },
        readingStartedAt: 'number?',

        // Want-to-read sort position (0 = top of WTR list).
        wtrPosition: 'integer?',

        // Cover art (base64-encoded). mimeType paired so the renderer
        // knows how to interpret coverImage. coverFit captures the baseline
        // fit mode (cover | contain); coverCrop stores non-destructive
        // normalized pan/zoom metadata for the user's chosen crop.
        coverImage: 'string?',
        mimeType: 'string?',
        coverFit: 'string?',
        coverCrop: 'json?',

        // Friend-matching identifiers (issue #111). work_key is the
        // OpenLibrary work key used for strict equality matching across
        // friends' libraries; isbn13 is the optional fallback.
        work_key: 'string?',
        isbn13: 'string?',

        // Per-book privacy flag (issue #129 / FRIENDS.md Surface 7).
        // True = excluded from share-log publication. Absent or false =
        // public (the publish-on-save path treats them identically).
        is_private: 'boolean?',

        // Free-form fields the user fills in.
        notes: 'string?',
        rating: 'integer?',
        // tags are user-entered, sometimes as a string (comma-separated)
        // and sometimes as a parsed array. `json?` accepts both shapes.
        tags: 'json?',
        // Whether the user owns this copy (paperback / hardcover toggle).
        owned: 'boolean?',

        // Audit timestamps.
        createdAt: 'number?',
        modifiedAt: 'number?',
      },
      shareable: true,
    },
    // Kudos (#239). Each account holds ONE record here — reactionId 'heart' —
    // and every ♥ it gives shares that record into the book owner's share-log
    // under content_id `reactions:<work_key>:heart` (see core/kudos.js). The
    // book identity lives only in that encrypted share-log op: the record's
    // primary key is a constant, so its plaintext Eid tag names no book.
    // Adding a collection changes no existing record shape, so `version`
    // stays put — a bump would make not-yet-updated clients skip new books.
    reactions: {
      primaryKey: 'reactionId',
      fields: {
        reactionId: 'string',
        kind: { type: 'string', enum: ['heart'] },
      },
      shareable: true,
    },
    // Agent write access (docs/AGENT_WRITE_ACCESS_DESIGN.md). One record per
    // ingest batch (split into parts past PART_SIZE bookIds) lists the books
    // an agent key added, which backs the notice, "Added by", the key's batch
    // list and Undo. importKey = `${importId}:${part}`; importId is derived
    // from the batch's items, so two devices ingesting the same items write
    // the same record. Never shared: provenance stays private.
    imports: {
      primaryKey: 'importKey',
      fields: {
        importKey: 'string',
        importId: 'string',
        part: 'integer',
        grantId: 'string',
        label: 'string?',
        addedAt: 'number',
        sources: 'json?',
        bookIds: 'json',
        undoneAt: 'number?',
      },
    },
    // Per-key Bookish settings for agent keys. Tarn's encrypted grant record
    // holds the inbox key and drops the entry on revoke; the label and the
    // review hold live here so they sync, and survive revocation for the
    // key's batch list.
    'agent-keys': {
      primaryKey: 'grantId',
      fields: {
        grantId: 'string',
        label: 'string',
        holdForReview: 'boolean?',
        createdAt: 'number?',
        revokedAt: 'number?',
      },
    },
    // Which assistant (OAuth client_id) the connector minted a key for
    // (docs/ASSISTANT_CONNECTOR_DESIGN.md), so reconnecting it replaces its
    // earlier key. Its own collection rather than a field on agent-keys:
    // reads drop unknown fields, so an older app updating an agent-keys
    // record would silently erase the new field. Never shared.
    'agent-connections': {
      primaryKey: 'grantId',
      fields: {
        grantId: 'string',
        clientId: 'string',
        connectedAt: 'number',
      },
    },
  },
});

export default bookishSchema;
