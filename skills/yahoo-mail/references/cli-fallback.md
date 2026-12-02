# Yahoo Mail CLI

Run `yahoo-mail-cli [--env-file PATH] [--mode MODE] <command> [options]`. Use the configured mode and keep credentials in the environment or local env file. Commands write JSON to stdout and errors to stderr. Exit codes are 0 for success, 1 for runtime, configuration, or permission errors, and 2 for invalid usage.

| Command | Options |
| --- | --- |
| `doctor` or `verify` | Check IMAP and SMTP and print the active mode. |
| `folders` | `--counts` includes total and unread counts. |
| `search` | `--folder`, `--query`, `--from`, `--to`, `--subject`, `--since YYYY-MM-DD`, `--before YYYY-MM-DD`, `--unseen`, `--flagged`, `--limit`, `--offset`. |
| `read UID` | `--folder`, `--html`, `--max-chars`. |
| `thread UID` | `--folder`, `--no-sent`, `--max-messages`. |
| `attachment UID` | `--folder`, `--index N` (zero-based) or `--filename NAME`, and optionally `--out-dir DIR` or `--base64`. |
| `draft` | `--to`, `--cc`, `--bcc`, `--subject`, `--text`, `--html`. |
| `reply UID` | `--folder`, `--text`, `--html`, `--reply-all`, and `--draft` (default) or `--send` (full mode). |
| `mark UID...` | `--folder`, `--seen` or `--unseen`, `--flagged` or `--unflagged`. |
| `move UID...` | `--from FOLDER --to FOLDER`. |
| `delete UID...` | `--folder`, `--permanent`. Moves to Trash by default. |
| `send` | `--to ADDRESS --subject TEXT`, optionally `--cc`, `--bcc`, `--text`, `--html`. |

`--folder` defaults to `INBOX`. Repeat recipient flags for multiple addresses when drafting or sending. The shell should quote values with spaces. Before sending or using `delete --permanent`, get explicit user confirmation as described in the [skill](../SKILL.md).
