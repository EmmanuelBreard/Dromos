# Apple Health release

## App Privacy label for App Store Connect

Use these answers for the iOS build. All listed data is linked to the account and used for App Functionality. Tracking is off.

| Category | Data | Feature |
|---|---|---|
| Health & Fitness | Health, Fitness | Heart rate, workouts, splits, energy, performance metrics and coaching |
| Location | Precise Location | Optional Apple Health workout routes shown on maps |
| Contact Info | Name, Email Address | Profile and authentication |
| Identifiers | User ID | Account ownership |
| User Content | Other User Content | Coach conversations and training preferences |
| Usage Data | Product Interaction | Request counts and proposal actions |

The manifest is bundled in the app. Enter and publish the label separately in App Store Connect before release.

## Review notes

Sign in with the review account supplied privately in App Review Information. New accounts can choose Connect Apple Health or Not now. Users who skip can later connect from Profile. Health access is read-only and optional. Dromos reads recent workouts and metrics for training analysis, shows available routes, and uses background delivery to match workouts. The Coach uses OpenAI for feedback and plan proposals. A proposal changes the schedule only after Apply.

## Release verification

- Enable HealthKit and background delivery on the signing profile. Archive in Xcode and inspect the signed entitlements and privacy report.
- Supply a working review account through App Store Connect. Keep its credentials out of git.
- Test permission denial, partial access, two accounts, locked-device delivery, unlock, offline retries, Watch duplicates and Health deletions on hardware.
- Check Coach intake with and without history. Verify Apply, Dismiss, Undo, a manual Calendar move, and rate-limit messages.
- Confirm the database migration and changed functions are released together before shipping. Older versions can still use their generation and sync endpoints.
