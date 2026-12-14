param([Parameter(Mandatory=$true)][string]$Source, [Parameter(Mandatory=$true)][string]$Target)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
if (Test-Path $Target) { throw 'The output icon already exists' }
$image = [System.Drawing.Image]::FromFile($Source)
$bitmap = New-Object System.Drawing.Bitmap(1024, 1024, ([System.Drawing.Imaging.PixelFormat]::Format32bppArgb))
$graphics = [System.Drawing.Graphics]::FromImage($bitmap)
try {
  $graphics.Clear([System.Drawing.Color]::Transparent)
  $graphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $graphics.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
  $graphics.DrawImage($image, 0, 0, 1024, 1024)
  $bitmap.Save($Target, [System.Drawing.Imaging.ImageFormat]::Png)
  Write-Output 'Generated a transparent 1024px copy of the same brand artwork.'
} finally { $graphics.Dispose(); $bitmap.Dispose(); $image.Dispose() }
