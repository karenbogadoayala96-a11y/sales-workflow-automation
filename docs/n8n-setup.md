# Trying it in n8n

Use a test Airtable base with fictitious data and a test Telegram bot. Do not point it at a real CRM.

1. **Airtable:** create a base with the tables `Leads`, `Drafts` and `Runs`, using the fields in `test/simulator/model.json`. In `Runs`, `run_id` and `autonumber` are an autonumber or formula field. In `Drafts`, `draft_id` is a formula. Import the CSV files from `data/`.
2. **Credentials in n8n:** an Airtable personal access token, limited to that base with read and write record scopes, and a Telegram bot token. Restrict the Airtable credential's allowed domains to `api.airtable.com`.
3. **Import** `workflows/error-handler.json` and `workflows/sales-weekly-drafts.json`. Select your credentials in the Telegram and Airtable nodes.
4. **Configure the `cfg` node** of both workflows: replace `REPLACE_BASE_ID`, `REPLACE_USER_ID` and `REPLACE_CHAT_ID`. These are identifiers, not secrets, but keep them out of version control.
5. **Settings:** in the sales workflow, set the error workflow to *Sales · error handler*. Check the 120 s timeout and the time zone, and limit concurrent production executions to 1.
6. **Test:** with the workflow published, send `/drafts` to the bot from the authorized private chat. The error workflow and the concurrency limit only apply to production executions, not to manual test runs.

Never commit exported workflows without checking them for pinned data, credentials and identifiers.
