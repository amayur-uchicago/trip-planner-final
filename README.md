# Trip planner (prototype)

A guided planner that makes one decision at a time and checks in with you after each one.

1. Trip: destination, dates, travelers, optional budget
2. Priorities: rank price, luxury, convenience, location, and more (most important first)
3. Flights: options with one recommendation, yes/no, or tell it why not
4. Stay: hotels and rental areas with location and price, yes/no, or pick another
5. Activities: ranked, destination-specific options (wineries for Napa, ski areas for Aspen), yes/no on each
6. Dining: restaurants with typical seating times for your dates, yes/no, then pick a day and time
7. Summary: your trip, a rough cost range, and a decision log you can copy

## Run it (Node 18+)

    npm install
    npm run mock        # try the UI with sample data, no key needed

To use Claude with live prices:

    cp .env.example .env     # then fill in both keys
    npm start                # open http://localhost:3000

- `ANTHROPIC_API_KEY`: from https://console.anthropic.com
- `SERPAPI_KEY`: from https://serpapi.com (free plan: 250 searches/month). Without it the
  app still runs, but flights and stays are AI estimates, and a banner says so.

## Live flight and hotel prices

For flights and places to stay, the server does this:

1. Searches Google Flights / Google Hotels through SerpApi (real fares and rates).
2. Sends those results to Claude with strict rules: rank only these options, never
   invent or change a price, time, rating, or location, and explain the ranking using
   the traveler's priorities.
3. Validates Claude's answer. Any id Claude makes up is dropped, and every price and
   time shown comes from the search data, never from Claude's text.
4. Shows the prices with a "fetched at" timestamp and links out to book.

Cost: one SerpApi search for flights, one for stays, and one more when you pick a flight
(to load return options). Results are cached for 30 minutes, so re-ranking after you say
no does not use extra searches. Changing Search settings does.

Limits: Google Flights prices are shopping prices, not guaranteed bookable fares. Flight
fares are per person (the app searches for one adult and multiplies by travelers).
Hotel rates use your traveler count. Airports are picked automatically from your city
names; check them under Search settings. Activities and restaurants still use Claude
with web search.

## Day-by-day plan and photos

The summary is a day-by-day plan. Claude places your chosen activities and restaurants on
days (grouped by area, respecting opening days, starting after your flight lands, and
keeping the last day light). The server then checks Claude's answer: it can only place
items you chose, cannot move a restaurant you already picked a day and time for, cannot
put a restaurant on a day it is closed, and anything it cannot place goes under "Not
scheduled". Every item has a "Move to" menu so you can fix a day yourself. If Claude is
unavailable, a simple rule-based plan is used instead.

Each item has a small photo beside it:

1. A Wikipedia photo, only when the article title closely matches the place name.
2. Otherwise the place's Google Maps listing photo (costs one SerpApi search per item,
   cached).
3. Otherwise a neutral lettered tile. The app never shows a loosely related picture for a
   specific business.

Photos always show their source. To avoid using any SerpApi searches on photos, set
`PHOTO_SOURCE=wiki` in `.env` (famous landmarks still get photos; small businesses get
tiles). A trip with about 8 activities and restaurants can use up to 8 extra searches
without that setting.

## Booking

The app does not book anything. The summary ends with a "Book it yourself" checklist:
every flight, stay, table, and activity has a link to the real booking or availability
page, a tick box to track what you've booked, and (for restaurants) a "Copy request
message" button that writes a ready-to-send table request. You confirm the final price
and pay on the booking site. This was a deliberate choice: real booking needs partner
access, payment handling, and legal notices, so it is out of scope for this prototype.

## How it works and what to trust

- **Real activity prices:** after the activities appear, the app looks up each one's price on the web, one request per activity, and the cards update as answers arrive. A price replaces the estimate only if Claude names a source page that actually appeared in its search results (`prices.js` checks this, so an invented link or number is dropped). Confirmed prices show a "published price" link to the page they came from, what the price covers, and the date checked. Anything it can't confirm keeps its estimate and says so. The lookup uses a few web searches per activity; set `PRICE_LOOKUP=0` in `.env` to turn it off. Restaurant prices are still estimates.
- Activities and restaurants show an average cost per person (for a restaurant, one meal before tax and tip). Claude gives the number, and `prices.js` checks it: values are rounded, capped, and replaced with a rough guess from the $ level if the number is missing or unusable. Each price is labeled "published price", "estimate", or "rough guess". The budget tracker adds up flights, lodging, and every activity and restaurant you say yes to, times your travelers. It does not count tips, transport, or meals you haven't picked.
- `server.js` holds the API key, validates input, builds the prompts, and calls Anthropic.
  The browser never sees the key or sends its own prompts.
- Web search is on by default, so ratings, hours, and seasonal info come from current
  sources. Each step shows a badge: "Checked against web search" or "From model
  knowledge: verify before booking". Turn search off with `WEB_SEARCH=0` in `.env`.
- Flights and stays use live data when `SERPAPI_KEY` is set. Restaurant times are typical
  seatings with closed days, not live reservation availability. Every option has a link so
  you can check the real thing.
- Say no to a stage and you must say why. That feedback is sent with the rejected
  options so the next round actually changes. For activities and restaurants, your
  yeses are kept and only the rest are replaced.
- Everything you do is written to the decision log on the summary page (options shown,
  recommendation, your choice, your reasons). Your progress is saved in the browser.

## Where to edit

- Look and feel: `public/style.css`. The fonts (Barlow and Barlow Condensed) are bundled in `public/fonts`, so the app looks the same offline. They are licensed under the SIL Open Font License (see `public/fonts/LICENSE-Barlow-OFL.txt`).
- Prompts: `buildPrompt` (activities, dining) in `server.js`, `buildRankPrompt` in `rank.js`
- SerpApi parsing: `serp.js`
- Priorities list: `CRITERIA` in `public/app.js`
- Model: `MODEL` in `.env`

## Deploying

Any Node host (Render, Railway, Fly.io). Set `ANTHROPIC_API_KEY` as an environment
variable on the host, never in the repo. A step with web search can take 30-60 seconds,
so check your host's request timeout. The rate limit is a simple per-IP counter.
