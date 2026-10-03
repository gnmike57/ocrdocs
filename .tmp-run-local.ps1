$ErrorActionPreference = 'Continue'
Set-Location 'C:\Users\lnxzf\Desktop\projects\ocrdocs'
$root = 'C:\Users\lnxzf\Desktop\projects\ocrdocs\.tmp-bulktest'
$env:PORT = '3210'
$env:HOST = '127.0.0.1'
$env:NODE_ENV = 'development'
$env:DATABASE_PATH = "$root\app.db"
$env:STORAGE_ROOT = "$root\storage"
$env:OCRDOCS_IMPORT_ENABLED = 'true'
$env:OCRDOCS_IMPORT_TOKEN = 'local-bulk-test-token'
$env:OCRDOCS_IMPORT_ROOT = $root
$env:OCRDOCS_QUEUED_DIR = "$root\queued"
$env:OCRDOCS_PARSED_DIR = "$root\parsed"
# gx10 runs the real script with OCRDOCS_PREPARSE_SHELL=bash. This Windows box
# has no POSIX `file`/`7z`, so point the same "bash" code path at Git Bash to
# exercise the real pre-parse.sh rather than the node test twin.
$env:OCRDOCS_PREPARSE_SHELL = 'bash'
$env:OCRDOCS_PREPARSE_SCRIPT = 'C:\Program Files\Git\bin\bash.exe'
Write-Output "[launch] PORT=$env:PORT SHELL=$env:OCRDOCS_PREPARSE_SHELL"
node --import tsx server.ts *> "$root\server.log"
