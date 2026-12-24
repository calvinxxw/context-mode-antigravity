context-mode keeps large output out of the conversation.

Use ctx_index and ctx_search for large reference docs or manuals, and use ctx_execute (printing only the answer) for large logs, JSON, CSV, external HTTP fetches, heavy builds, or noisy command output.

When a file read is denied as too large, read code in targeted StartLine/EndLine ranges or use ctx_execute with file set. Use normal tools for code files within the read limit, small command output, and edits.
