# Evolve Calendars

A shared calendar for the web and the desktop, modelled on how CalendarWiz works: a full month grid, highlighted events, and a color legend along the bottom.

## What it does

- Month, week, day and list views, with search, printing, and drag and drop
- Accounts that each have their own private calendars, shared with others as "can edit" or "can view"
- A menu at the top to look at one calendar by itself, or tick several and see them together, with a dot on each event for the calendar it is on
- Mac and Windows apps that keep working when the site or the internet is down, and sync when it is back
- Events highlighted by color, where you name what each color means
- All-day events come first in each day, then the order of the colors sets the order of events, and several calendars seen together go by time
- Days from the months before and after shown in the month view, or turned into black squares in Settings
- A banner color for each month, which each person picks in Settings
- Font, size, bold, italic and underline per color or per event
- Repeats by day, week, month or year, on chosen weekdays, on days like "the last Friday", on hand-picked dates, and for birthdays
- Changes to a repeating event apply to one, to all later ones, or to every one
- Times follow the time zone of each device as it changes, or stay in one time zone picked in Settings
- An event can be set in another time zone, by typing "6pm EST" or picking a city, and still shows at the right time wherever you are
- A setting to show each event at the time where it happens, labeled with that time zone, in place of the viewer's own time
- A time zone converter in the event window, showing when the event happens in any cities you add
- Holidays shown by themselves: US, Christian, Jewish, Muslim, Hindu, Sikh, Buddhist, East Asian and from around the world, each kind switched on or off in Settings
- Reminders by email and as alerts on a computer or phone

## Use it

[Download the app for Mac or Windows](https://github.com/jedward925/Evolve-Calendars/releases/latest). It updates itself after that. It syncs with the hosted site named in `shared/site.ts`, where you make an account or sign in. A copy that already keeps its own calendar on the computer goes on using that one. To switch, choose **Calendar address…** in the menu.

To run it from the code you need Node 24 or later:

```
npm install
npm start
```

| Command | Purpose |
|---|---|
| `npm start` | Build and run the web version |
| `npm run app` | Build and run the desktop version |
| `npm test` | Run the tests |
| `npm run check` | Check types |
| `npm run package:mac` | Make the Mac installers |
| `npm run package:win` | Make the Windows installer |
| `npm run publish:apps` | Publish the pushed version to everybody's apps |

## Updates

Every push to `main` builds and tests the Windows app on GitHub, and the hosted site updates when that passes. The Mac app is built on the developer's own Mac. After a push, run `npm run publish:apps` there: it builds and tests the Mac app from the pushed code, waits for the Windows one, and publishes both. Nothing reaches the installed apps until it has run. Changes to `.md` files alone build nothing.

Each build is opened and used, and the last published version is updated to it, before it is published.

Installed apps look for a new version when they open and every four hours. They install it when the window is closed, or ask to restart if it is open.

## Working offline

The app opens from its own copy of the calendars you can see, never from the site. Everything you add, move, edit or delete is saved on the computer first, then sent to the site in the order you did it. Changes made elsewhere arrive on their own.

- If the same event was changed in two places, the later change stays, and the app says which one it kept.
- Reminders come up on the computer while the site is down. Email reminders come from the site.
- Signing in, making an account, sharing, adding calendars and changing colors need the site.
- Signing out deletes the copy from the computer.

`server/mirror.ts` does this. `node test/desktop.mjs offline` runs the real app against a site that goes away and comes back, and every release has to pass it.

## Phones

Open the hosted calendar in the phone's browser and add it to the Home Screen. An iPhone and iPad app is kept on the `mobile-app-archive` branch and is not being worked on.

## Where data lives

One SQLite file, `calendar.db`, on Mac in `~/Library/Application Support/Evolve Calendars/data` and on Windows in `%APPDATA%\Evolve Calendars\data`. Copy that folder to back it up while the app is closed. An app that syncs with a site keeps its copy next to it, in `synced`, and the site holds the original.

## Hosting it

Run `node dist/server/main.mjs` behind a web server that provides HTTPS, with these settings:

| Setting | Meaning |
|---|---|
| `PUBLIC_URL` | The full address, such as `https://calendar.example.com`. Links and secure sign-in depend on it. |
| `HOST`, `PORT` | Where to listen. The defaults are `127.0.0.1` and `4280`. |
| `EVOLVE_DATA_DIR` | Folder for the data |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM` | Email account for reminders. These replace the one in Settings. |
| `TRUST_PROXY` | Number of proxies in front, default 1 |
| `SETUP_CODE` | A long password you make up. The site asks for it once, before the first account can be made. |

On the first visit a hosted site asks for the setup code, then either takes in a copy of `calendar.db` from a computer, with its accounts and events, or starts empty. The first account runs the site. After that nobody can make an account for themselves: the person who runs the site adds each person in **Settings**, under **People**, and they get a link to choose a password. The link is emailed if email is set up, and can be copied either way. It works once, for 7 days. People can be removed there too, which deletes their calendars. Each account starts with its own calendar that nobody else can see.

To share a calendar, choose **Share** and enter the email address of somebody who has an account. They see the invitation when they next look. Email reminders go only to addresses that are confirmed.

`render.yaml` holds these settings for hosting on Render with a disk for the data. In the desktop app, choose **Calendar address…** in the menu and enter the domain.

Phone alerts in a browser need the hosted HTTPS address. On an iPhone, add the site to the Home Screen first.
