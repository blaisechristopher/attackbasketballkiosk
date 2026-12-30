# Firestore Security Specification (`security_spec.md`)

## 1. Data Invariants & Master Source of Truth
- **Default-Deny Baseline**: Catch-all `match /{document=**} { allow read, write: if false; }` denies every undeclared path.
- **Identity & Role Integrity**:
  - `isSignedIn()` requires `request.auth != null` (supports Google Sign-In and Silent Anonymous Auth for player check-ins).
  - `isVerifiedUser()` requires `isSignedIn() && request.auth.token.email_verified == true`.
  - `isAdmin()` strictly requires `isVerifiedUser()` AND either a bootstrapped owner email (`blaise123bull@gmail.com` or `blaisebullinger@gmail.com`) or existence of `/admins/$(request.auth.uid)`. Anonymous sessions can NEVER satisfy `isAdmin()`.
- **Roster Master Source of Truth (`/members/{memberCode}`)**:
  - Only `isAdmin()` can list, create, update, or delete members.
  - Signed-in sessions (including silent anonymous player sessions) may perform single-document `get` lookups by exact `memberCode` (no bulk `list` scraping) to validate membership before check-in.
  - `memberCode` must match `^[A-Z0-9-]+$` (length 3..12) and equal `incoming().code`.
- **Private Member Emails (`/memberEmails/{memberCode}`)**:
  - Strictly admin-only (`allow get, list, create, update, delete` require `isAdmin()`). Anonymous check-in sessions and non-admin accounts can NEVER read or write player email addresses.
  - `memberCode` must match `^[A-Z0-9-]+$` (length 3..12) and equal `incoming().code`; `email` length 3..160.
- **Check-In Referential & Auth Integrity (`/checkins/{checkinId}`)**:
  - Creating a check-in requires `isSignedIn()`, `incoming().createdByUid == request.auth.uid`, `incoming().createdAt == request.time`, and `exists(/databases/$(database)/documents/members/$(incoming().memberCode))`.
  - `allow list` restricts non-admin queries strictly via `resource.data.createdByUid == request.auth.uid`; admins may list all check-ins.
  - Check-ins are immutable (`allow update: if false`), and only `isAdmin()` may clear/delete logs.
- **Station Settings (`/settings/station`) & Admins (`/admins/{adminUid}`)**:
  - Any `isSignedIn()` session can `get` `/settings/station`; `allow list` is denied.
  - Only `isAdmin()` can write settings or manage `/admins/{adminUid}`; `/admins/{adminUid}` reads also strictly require `isVerifiedUser()`.

## 2. The "Dirty Dozen" Attack Payloads (All Must Yield PERMISSION_DENIED)
1. **Unauthenticated Member Read**: Unauthenticated `get` or `list` on `/members/3050`.
2. **Member Roster Scraping by Anonymous or Non-Admin**: Anonymous or non-admin user calling `list` on `/members`.
3. **Anonymous Admin Escalation**: Anonymous session calling `get` or `create` on `/admins/$(request.auth.uid)`, or writing `/members/3050` or `/settings/station`.
4. **Email Spoofing Admin Bypass**: Token with `email: "blaise123bull@gmail.com"` and `email_verified: false` writing `/members/3050`.
5. **Unregistered Member Check-In**: Anonymous or verified user creating `/checkins/chk_1` with `memberCode: "9999"` when `/members/9999` does not exist.
6. **Impersonated Check-In UID**: Anonymous or verified user creating `/checkins/chk_1` with `createdByUid: "other-uid"`.
7. **Forged Client Timestamp**: Signed-in user creating `/checkins/chk_1` with a backdated `createdAt` instead of `request.time`.
8. **Check-In Log Tampering**: Any user attempting `update` on `/checkins/chk_1` to alter `memberCode` or `memberName`.
9. **Check-In List Scraping by Non-Admin**: Anonymous or non-admin user calling `list` on `/checkins` without scoping `where('createdByUid', '==', uid)`.
10. **Path ID Poisoning**: Creating `/members/bad$id_too_long_...` or `/members/1042` with mismatched `code: "9999"`.
11. **Shadow Ghost Field on Member Create**: Admin sending `{ code: "3050", name: "Jordan Bell", updatedBy: uid, createdAt: serverTimestamp, updatedAt: serverTimestamp, role: "admin" }`.
12. **Non-Admin Settings Override**: Anonymous or non-admin user updating `/settings/station` (`autoResetSeconds: 1`).
