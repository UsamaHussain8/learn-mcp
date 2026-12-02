# Step 00: Readiness check notes

## Tool versions

Checked on 2026-11-30.

| Tool | Version |
| --- | --- |
| Node.js | v24.20.0 |
| npm | 11.19.0 |
| Git | 2.30.1.windows.1 |
| Wrangler (`npx wrangler`) | 4.169.1 |

## The seven checks

| Check | Passed? | What I read |
| --- | --- | --- |
| 1. Git and GitHub | Passed | I can fork, clone, read status and changes, commit and push using both Git and Github desktop and add tags using github desktop|
| 2. The terminal | Passed | I can run the versions command (although Node and Git must be in PATH) and installed wrangler. I also added an env. var. to Powershell. Another window of powershell can not read it because it is local to the first window (where it is set the value) and not in PATH or in a 'shared memory' |
| 3. Reading TypeScript | Passed | 1. ok:false because sku and positive whole quantity is required. Here, quantity is decimal. Fetch returns a promise, which returns a value in the future (network call, I/O or database) so we wait for that line. For 404, it returns, Stock Service answered 404.|
| 4. HTTP, JSON and APIs | Passed | In my case, HTTP/1.1 is the protocol and the version/standard and 200 is the status (OK). content-type is application/json and the "default_branch" is main. It would return 404 if no such repo existed. |
| 5. SQL basics | Passed | Karachi Foods | 500 because Lahore Traders had a total amount of 50 only which is less than 100 (a condition in the WHERE clause) |
| 6. Keeping secrets safe | Passed | Locally from dev.vars. In production we have wrangler secret put NEON_URL provided by npx wrangler. Once an API Key is on GitHub, just removing it is not enough as its public. Rotate it. |
| 7. Working with Claude in a Claude project | Passed | I have my own local learn-mcp folder and my own GitHub fork and I will push to there myself. I can initiate skills myself.  /build-mcp-server which deployment model fits tells me a remote MCP server over streamable HTTP, on Cloudflare Workers is the recommended option. It also says it can work only with the current folder, has some connectors, can never commit or push.|


## Reflection

I learnt how to set up Github Desktop App and push code from it to the remote repository (previously I used git bash or IDEs or Claude Code) and also picked up what and why about **tags**. I also solidified TypeScript concepts. Answering the TS question was a bit hard but I remembered the Promise concept and went through the zod chapter in Agent Factory book and answered the TS question correctly in the first attempt.
