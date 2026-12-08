# print-text.ps1
# Driver-mode printing on Windows (PRINT_MODE=driver), for printers that
# ignore raw ESC/POS. The normal path is print-raw.ps1.
#
# Reads one receipt from stdin as JSON and prints it as a single job, so the
# driver cuts once, at the end, as with ESC/POS. The client has already wrapped
# the text and picked each line's point size so it fills the paper width:
#   { "lines": [ { "pt": 7.09, "cw": 4.256, "lh": 9.9, "ch": 8.5, "invert": false,
#                  "spans": [ { "t": "From:", "b": true, "u": false, "e": false } ] },
#                { "img": "C:\\...\\job.bmp", "w": 204.3, "h": 14.2 } ] }
# pt = Lucida Console size, cw = character cell width, lh = line height,
# ch = the printer font's character height. Lucida is wider for its height than
# a printer font, so text is stretched vertically to ch. A span with e set is
# one emoji, two cells wide. An img entry is a picture drawn w x h. All sizes
# are in points.

param(
  [string]$PrinterName = ""
)

[Console]::InputEncoding  = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

Add-Type -AssemblyName System.Drawing

$job   = [Console]::In.ReadToEnd() | ConvertFrom-Json
$lines = @($job.lines)

$pd = New-Object System.Drawing.Printing.PrintDocument
if ($PrinterName -ne "") { $pd.PrinterSettings.PrinterName = $PrinterName }
$pd.DefaultPageSettings.Margins = New-Object System.Drawing.Printing.Margins(0, 0, 0, 0)

$fmt    = [System.Drawing.StringFormat]::GenericTypographic
$fonts  = @{}
$images = @{}

function Get-Font($pt, $bold, $underline, $emoji) {
  $key = "$pt|$bold|$underline|$emoji"
  if (-not $script:fonts.ContainsKey($key)) {
    $style = [System.Drawing.FontStyle]::Regular
    if ($bold)      { $style = $style -bor [System.Drawing.FontStyle]::Bold }
    if ($underline) { $style = $style -bor [System.Drawing.FontStyle]::Underline }
    $family = if ($emoji) { "Segoe UI Emoji" } else { "Lucida Console" }
    $script:fonts[$key] = New-Object System.Drawing.Font($family, [float]$pt, $style)
  }
  return $script:fonts[$key]
}

# -- Box drawing ---------------------------------------------------------------
# The box-drawing characters the client uses for header boxes and dividers are
# drawn as solid bars that fill the whole character cell and line height, so
# neighbouring characters join into unbroken lines. Font glyphs leave gaps at
# 203 dpi. h/v = a straight line (1 single, 2 double); sh/sv = a double corner's
# arms (+1 right/down, -1 left/up). Other box characters print from the font.
$BOX = @{
  ([string][char]0x2500) = @{ h = 1 }            # light horizontal
  ([string][char]0x2502) = @{ v = 1 }            # light vertical
  ([string][char]0x2550) = @{ h = 2 }            # double horizontal
  ([string][char]0x2551) = @{ v = 2 }            # double vertical
  ([string][char]0x2554) = @{ sh = 1;  sv = 1 }  # double down and right
  ([string][char]0x2557) = @{ sh = -1; sv = 1 }  # double down and left
  ([string][char]0x255A) = @{ sh = 1;  sv = -1 } # double up and right
  ([string][char]0x255D) = @{ sh = -1; sv = -1 } # double up and left
}

function Fill-HBar($g, $brush, $xa, $xb, $yc, $t) {
  $g.FillRectangle($brush, [float][Math]::Min($xa, $xb), [float]($yc - $t / 2), [float][Math]::Abs($xb - $xa), [float]$t)
}
function Fill-VBar($g, $brush, $ya, $yb, $xc, $t) {
  $g.FillRectangle($brush, [float]($xc - $t / 2), [float][Math]::Min($ya, $yb), [float]$t, [float][Math]::Abs($yb - $ya))
}

# Draws one box character in the cell x0..x1 by y0..y1 (the full line), with
# its horizontal strokes centred on cy (the middle of the text).
function Draw-Box($g, $brush, $box, $x0, $x1, $y0, $y1, $cy, $t) {
  $cx = ($x0 + $x1) / 2
  $d  = $t * 1.5
  if     ($box.h -eq 1) { Fill-HBar $g $brush $x0 $x1 $cy $t }
  elseif ($box.h -eq 2) { Fill-HBar $g $brush $x0 $x1 ($cy - $d) $t; Fill-HBar $g $brush $x0 $x1 ($cy + $d) $t }
  elseif ($box.v -eq 1) { Fill-VBar $g $brush $y0 $y1 $cx $t }
  elseif ($box.v -eq 2) { Fill-VBar $g $brush $y0 $y1 ($cx - $d) $t; Fill-VBar $g $brush $y0 $y1 ($cx + $d) $t }
  else {
    # A double corner: the outer pair of strokes meet on the corner's far
    # side, the inner pair on its near side.
    $sh = $box.sh; $sv = $box.sv
    $hEdge = if ($sh -gt 0) { $x1 } else { $x0 }
    $vEdge = if ($sv -gt 0) { $y1 } else { $y0 }
    $outY = $cy - $sv * $d; $inY = $cy + $sv * $d
    $outX = $cx - $sh * $d; $inX = $cx + $sh * $d
    Fill-HBar $g $brush ($outX - $sh * $t / 2) $hEdge $outY $t
    Fill-HBar $g $brush ($inX  - $sh * $t / 2) $hEdge $inY  $t
    Fill-VBar $g $brush ($outY - $sv * $t / 2) $vEdge $outX $t
    Fill-VBar $g $brush ($inY  - $sv * $t / 2) $vEdge $inX  $t
  }
}

$lineIndex = 0

$pd.Add_PrintPage({
  param($sender, $ev)
  $g = $ev.Graphics
  $g.PageUnit = [System.Drawing.GraphicsUnit]::Point
  $g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAlias
  $clip = $g.VisibleClipBounds
  $y = [float]$clip.Y

  while ($script:lineIndex -lt $script:lines.Count) {
    $line = $script:lines[$script:lineIndex]
    $lh   = if ($line.img) { [float]$line.h } else { [float]$line.lh }
    if ($y + $lh -gt ($clip.Y + $clip.Height) -and $y -gt $clip.Y) {
      $ev.HasMorePages = $true
      return
    }
    $script:lineIndex++

    if ($line.img) {
      if (-not $script:images.ContainsKey($line.img)) {
        $script:images[$line.img] = [System.Drawing.Image]::FromFile($line.img)
      }
      $g.DrawImage($script:images[$line.img], [System.Drawing.RectangleF]::new([float]$clip.X, $y, [float]$line.w, [float]$line.h))
      $y += $lh
      continue
    }

    $brush = [System.Drawing.Brushes]::Black
    if ($line.invert) {
      $g.FillRectangle([System.Drawing.Brushes]::Black, [float]$clip.X, $y, [float]$clip.Width, $lh)
      $brush = [System.Drawing.Brushes]::White
    }

    $pt = [float]$line.pt
    $ch = if ($line.ch) { [float]$line.ch } else { $pt }
    $cw = if ($line.cw) { [float]$line.cw } else { 0.6 * $pt }
    $sy = $ch / $pt                                   # Lucida's cell height is 1 em
    $t  = [Math]::Max(0.6, $ch * 0.07)                # box stroke, ~2 dots at Normal

    # Every character sits on a fixed grid of $cw-wide cells (an emoji takes
    # two), as on the printer, so columns line up from line to line whatever
    # GDI measures for bold text and spaces. Start just right of the edge: at
    # exactly x=0 GDI can clip the first character's left side bearing.
    $x0  = [float]$clip.X + 0.001
    $col = 0
    foreach ($span in @($line.spans)) {
      $text = [string]$span.t
      if ($span.e) {
        # Emoji keep their own proportions, centred in the text's height.
        $f = Get-Font $pt $false $false $true
        $g.DrawString($text, $f, $brush, [System.Drawing.PointF]::new($x0 + $col * $cw, $y + ($ch - $pt) / 2), $script:fmt)
        $col += 2
        continue
      }
      # Underline is drawn as one bar under the span, spaces included, as the
      # printer does; GDI's underline would stop at every space.
      if ($span.u) {
        Fill-HBar $g $brush ($x0 + $col * $cw) ($x0 + ($col + $text.Length) * $cw) ($y + 0.86 * $ch) $t
      }
      $font = Get-Font $pt $span.b $false $false
      foreach ($c in $text.ToCharArray()) {
        $x = $x0 + $col * $cw
        $col++
        if ($c -eq ' ') { continue }
        $s = [string]$c
        $box = $script:BOX[$s]
        if ($box) {
          Draw-Box $g $brush $box $x ($x + $cw) $y ($y + $lh) ($y + $ch / 2) $t
        } else {
          $state = $g.Save()
          $g.TranslateTransform(0, $y)
          $g.ScaleTransform(1, $sy)
          $g.DrawString($s, $font, $brush, [System.Drawing.PointF]::new($x, 0), $script:fmt)
          $g.Restore($state)
        }
      }
    }
    $y += $lh
  }
  $ev.HasMorePages = $false
})

$pd.Print()
foreach ($f in $fonts.Values) { $f.Dispose() }
foreach ($im in $images.Values) { $im.Dispose() }
$pd.Dispose()
