# A queue uses one duplex connection. Deno.open on a Windows device path
# would require --allow-all. Keep the launcher's existing permissions.
param([Parameter(Mandatory)][ValidatePattern('^[A-Za-z0-9_-]+$')][string]$Player)
$ErrorActionPreference = 'Stop'
$pipe = [IO.Pipes.NamedPipeClientStream]::new(
    '.', "mpv-bridge-$Player", [IO.Pipes.PipeDirection]::InOut,
    [IO.Pipes.PipeOptions]::Asynchronous
)
try {
    $pipe.Connect(2500)
    $inputStream = [Console]::OpenStandardInput()
    $outputStream = [Console]::OpenStandardOutput()
    $fromPlayer = $pipe.CopyToAsync($outputStream)
    $toPlayer = $inputStream.CopyToAsync($pipe)
    # Exit when either mpv or the bridge closes its end.
    [void][Threading.Tasks.Task]::WaitAny([Threading.Tasks.Task[]]@($fromPlayer,$toPlayer))
} finally {
    $pipe.Dispose()
}
