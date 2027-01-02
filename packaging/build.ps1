# Builds dist\AgentChat.exe with the C# compiler that ships with Windows. No downloads needed.
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot
$dist = Join-Path $root 'dist'
New-Item -ItemType Directory -Force $dist | Out-Null

# Icon: two overlapping chat bubbles
Add-Type -AssemblyName System.Drawing
$bmp = New-Object System.Drawing.Bitmap 256, 256
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.SmoothingMode = 'AntiAlias'
function Add-Bubble($x, $y, $w, $h, $tail, $color) {
    $p = New-Object System.Drawing.Drawing2D.GraphicsPath
    $r = 56
    $p.AddArc($x, $y, $r, $r, 180, 90); $p.AddArc($x + $w - $r, $y, $r, $r, 270, 90)
    $p.AddArc($x + $w - $r, $y + $h - $r, $r, $r, 0, 90); $p.AddArc($x, $y + $h - $r, $r, $r, 90, 90)
    $p.CloseFigure()
    $b = New-Object System.Drawing.SolidBrush ([System.Drawing.ColorTranslator]::FromHtml($color))
    $g.FillPath($b, $p)
    $g.FillPolygon($b, [System.Drawing.Point[]]@(
        (New-Object System.Drawing.Point $tail, ($y + $h - 20)), (New-Object System.Drawing.Point ($tail + 44), ($y + $h - 20)), (New-Object System.Drawing.Point $tail, ($y + $h + 32))))
}
Add-Bubble 8 20 176 128 40 '#0066cc'
Add-Bubble 84 92 164 116 176 '#70b9ff'
$g.Dispose()
$png = New-Object System.IO.MemoryStream
$bmp.Save($png, [System.Drawing.Imaging.ImageFormat]::Png)
$ico = Join-Path $dist 'AgentChat.ico'
$w = New-Object System.IO.BinaryWriter ([System.IO.File]::Create($ico))
$w.Write([uint16]0); $w.Write([uint16]1); $w.Write([uint16]1)
$w.Write([byte[]](0, 0, 0, 0)); $w.Write([uint16]1); $w.Write([uint16]32); $w.Write([uint32]$png.Length); $w.Write([uint32]22)
$w.Write($png.ToArray()); $w.Close()

$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$out = Join-Path $dist 'AgentChat.exe'
$res = 'app.mjs', 'app.html', 'server.mjs', 'connect.mjs', 'index.html', 'ui.css', 'ui.js' | ForEach-Object { "/resource:$(Join-Path $root $_),$_" }
& $csc /nologo /target:winexe /platform:x64 /optimize+ /codepage:65001 "/out:$out" "/win32icon:$ico" "/win32manifest:$(Join-Path $PSScriptRoot 'app.manifest')" `
    /reference:System.Windows.Forms.dll /reference:System.Drawing.dll $res (Join-Path $PSScriptRoot 'Launcher.cs')
if ($LASTEXITCODE) { throw 'Build failed' }
Remove-Item $ico
Get-Item $out | Select-Object FullName, Length
