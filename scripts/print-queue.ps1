param(
  [ValidateSet('list', 'delete', 'clear')][string]$Action = 'list',
  [string]$Printer = '',
  [int]$JobId = 0
)
# Inspects or clears jobs in the Windows Print Queue for the selected (or default) printer.
$ErrorActionPreference = 'Stop'
try {
  Add-Type -AssemblyName System.Drawing
  $target = $Printer
  if (-not $target) { $target = (New-Object System.Drawing.Printing.PrinterSettings).PrinterName }

  if ($Action -eq 'delete' -and $JobId -gt 0 -and $target) {
    try { Remove-PrintJob -PrinterName $target -ID $JobId -ErrorAction Stop }
    catch {
      Get-CimInstance Win32_PrintJob -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -like "$target,*" -and $_.JobId -eq $JobId } |
        Remove-CimInstance -ErrorAction SilentlyContinue
    }
  } elseif ($Action -eq 'clear' -and $target) {
    try { Get-PrintJob -PrinterName $target -ErrorAction SilentlyContinue | Remove-PrintJob -ErrorAction SilentlyContinue } catch {}
    Get-CimInstance Win32_PrintJob -ErrorAction SilentlyContinue |
      Where-Object { $_.Name -like "$target,*" } |
      Remove-CimInstance -ErrorAction SilentlyContinue
  }

  $pState = 'Unknown'
  $offline = $false
  if ($target) {
    $wp = Get-CimInstance Win32_Printer -Filter ("Name='" + ($target -replace "'", "''") + "'") -ErrorAction SilentlyContinue
    if ($wp) {
      $offline = [bool]($wp.WorkOffline -or $wp.PrinterStatus -eq 7 -or $wp.ExtendedPrinterStatus -eq 7)
      $pState = if ($offline) { 'Offline' } elseif ($wp.PrinterStatus -eq 4) { 'Printing' } elseif ($wp.PrinterStatus -eq 3) { 'Ready' } else { "Status $($wp.PrinterStatus)" }
    }
  }

  $jobs = @()
  if ($target) {
    $raw = @(Get-PrintJob -PrinterName $target -ErrorAction SilentlyContinue)
    foreach ($j in $raw) {
      $submitted = if ($j.SubmittedTime) { ([datetime]$j.SubmittedTime).ToString('HH:mm:ss') } else { '' }
      $jobs += [ordered]@{
        id = [int]$j.Id
        document = [string]$j.DocumentName
        status = [string]$j.JobStatus
        submitted = $submitted
        pages = [int]$j.TotalPages
      }
    }
  }

  $res = [ordered]@{ printer = [string]$target; printerState = $pState; offline = $offline; jobs = $jobs }
  Write-Output (ConvertTo-Json -InputObject $res -Depth 4 -Compress)
} catch {
  Write-Output ('{"error":' + (ConvertTo-Json -InputObject $_.Exception.Message) + '}')
}
