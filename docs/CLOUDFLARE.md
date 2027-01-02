# Put a view-only copy online with Cloudflare

Share part of a project with people who don't use Multaqa. They open a private web address, type their email address,
enter the code they are sent, and can read but not change anything. Your data repo, your computer and your channels
are never connected to the site.

**You need:** Multaqa with a project in it, a Cloudflare account (the free plan is enough for a small group), and
[Node.js](https://nodejs.org/) for Cloudflare's own tool, Wrangler (4.36 or newer). The examples use a project called `garden`.
Cloudflare changes its pages now and then; if a button has moved, follow the linked Cloudflare page.

## How it is protected

| Lock | What it does |
| --- | --- |
| The list of what is shared | Only the docs, sheets and whiteboards you name are copied. The build stops on names you protect, keys and personal data |
| Cloudflare Access | Asks for a sign-in before any page or file is sent |
| `share/worker.js` | Checks that sign-in again on every request, with its own list of email addresses. If a setting is missing, nobody gets in |
| Rate limit | About 120 requests a minute for each person |

Everyone you invite sees the same copy, so never put something in it that only one of them may read.
The checks are a safety net. Read the finished copy yourself before it goes online.

## 1. Choose what to share

Make `local/share/garden.json` (Git ignores `local/`, so it stays on your computer):

```json
{
  "project": "garden",
  "docs": ["README.md"],
  "sheets": ["garden-budget"],
  "boards": ["garden"],
  "never": ["Full Name Of Someone"]
}
```

`never` lists names that must not appear. The top of `tools/share-copy.py` explains the other settings, such as leaving
out a section or replacing words.

## 2. Build the copy and read it

```sh
python3 tools/share-copy.py local/share/garden.json
python3 -m http.server 8970 --bind 127.0.0.1 --directory local/share/garden-site
```

Open http://127.0.0.1:8970 and read every page. Press Ctrl+C in the terminal to stop it.

## 3. Prepare Cloudflare

1. Turn on two-factor sign-in for your Cloudflare, GitHub and email accounts.
2. Set up [Zero Trust](https://developers.cloudflare.com/cloudflare-one/setup/) and choose a team name. Your team address
   is `https://TEAM.cloudflareaccess.com`.
3. Add [One-time PIN](https://developers.cloudflare.com/cloudflare-one/integrations/identity-providers/one-time-pin/) as a
   login method. This is the code sent by email.

## 4. Put up the locked, empty site

```sh
cp share/wrangler.example.jsonc local/share/wrangler.jsonc
npx wrangler login
npx wrangler kv namespace create COPY
```

In `local/share/wrangler.jsonc`, change `name`, set `directory` to `./garden-site`, and paste the namespace ID the last
command printed. Leave `TEAM_DOMAIN` and `POLICY_AUD` for now. Then:

```sh
npx wrangler deploy --config local/share/wrangler.jsonc
```

Open the address it prints. It must say **Not allowed.** No project text is online yet.

## 5. Turn on the sign-in

1. In Cloudflare, open **Workers & Pages**, your worker, then **Access**, and protect it for production **and** previews
   ([Cloudflare's guide](https://developers.cloudflare.com/workers/configuration/cloudflare-access/)).
2. Allow exact email addresses only. Don't allow a whole domain such as `gmail.com`, or "everyone".
3. Copy the application's **Audience (AUD) tag**. Put it in `POLICY_AUD` and your team address in `TEAM_DOMAIN`.
4. Give the worker the same email addresses, separated by commas, and deploy again:

```sh
npx wrangler secret put ALLOWED_EMAILS --config local/share/wrangler.jsonc
npx wrangler deploy --config local/share/wrangler.jsonc
```

## 6. Test it while it is still empty

In a private browser window, without signing in, try the address, then the address with `/data.json` and `/app.js`. Each
must show the sign-in page. Then sign in with an address on the list: the page opens without any project text.
If anything opens without a sign-in, stop and turn off the `workers.dev` address in the worker's settings.

## 7. Add the text

Create a Cloudflare [API token](https://developers.cloudflare.com/fundamentals/api/get-started/create-token/) that can do
one thing: **Workers KV Storage: Edit**, for this account only, with an end date. Such a token can change the text but not
the code or the sign-in. Never put it in a file, a chat or Git.

```sh
printf 'Token: '; read -rs CLOUDFLARE_API_TOKEN; echo; export CLOUDFLARE_API_TOKEN
export CLOUDFLARE_ACCOUNT_ID=... COPY_NAMESPACE_ID=...
python3 tools/share-upload.py local/share/garden-site
unset CLOUDFLARE_API_TOKEN
```

Repeat steps 2 and 7 whenever you want to update the text. After updating Multaqa itself, also deploy again (step 4).
Do step 6 once more: signed out, everything must still ask for a sign-in.

## 8. Update by itself (optional)

`share/update-copy.example.yml` is a GitHub job that does steps 2 and 7 after every Sync. Its first lines explain where it
goes. In your **private** data repo on GitHub:

1. Make an environment called `view-only-copy` that only the `main` branch can use.
2. Put the token there as the secret `COPY_KV_TOKEN`, and add the variables `COPY_ACCOUNT_ID` and `COPY_NAMESPACE_ID`.
3. Replace `FULL_COMMIT_ID` with the full ID of the Multaqa version you checked.
4. In the list of what is shared, add `"missing_ok": true`, and `keep_sections` for each doc with a section left out.

After this, what you write in a shared doc goes online at the next Sync, without anyone reading it first. Anyone who can
push to that repo can change the job and use its token.

## Add or remove someone

There are two lists, and a person must be on both.

- **Add:** put the address in the Access policy (**Zero Trust > Access controls > Policies**) and in `ALLOWED_EMAILS`.
  Setting `ALLOWED_EMAILS` replaces the whole list, so type every address again, yours included.
- **Remove:** change `ALLOWED_EMAILS` first, which shuts them out at once. Then change the policy.

## If something is wrong

| You see | Do this |
| --- | --- |
| "Not allowed" after signing in | The address is missing from `ALLOWED_EMAILS`, or `TEAM_DOMAIN` or `POLICY_AUD` is wrong |
| No code arrives | Check spam and the spelling. Cloudflare shows the same page for an address that isn't on the list, but sends nothing |
| The page opens but is empty | The text isn't uploaded yet (step 7) |
| "Too many requests" | Wait a minute |
| You need it offline now | Turn off the `workers.dev` address in the worker's settings |
