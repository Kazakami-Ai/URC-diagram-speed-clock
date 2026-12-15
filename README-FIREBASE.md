# P-System Firebase deployment folder

## Replace the Firebase config

Replace the placeholder strings only in `firebase-config.js` with the values from Firebase Console > Project settings > Your apps. Keep the values quoted as strings. Copy `databaseURL` exactly from the Realtime Database page.

The example values are placeholders and will not connect until replaced.

## Publish the Realtime Database rules

Open Firebase Console > Realtime Database > Rules. Copy the contents of `database.prod.rules.json` there and publish the rules. These rules allow anyone to read and write the database, matching the requested no-login setup.

## Publish the website

Upload the contents of this folder as the root of the GitHub Pages site, then enable Pages for the repository's default branch and root folder. Keep the `sounds` directory with the HTML and JavaScript files. Open the site over its HTTPS GitHub Pages URL.

After opening `admin.html`, save the clock speed and start time once so `/tick/settings` exists in the production database. Select the four schedule files there and save them to `/schedule/files`; the station, dispatcher, and monitor pages read those filenames from Firebase. Add future schedule JSON filenames to `schedule-manifest.json` under the matching direction and kind.
