#Requires -Version 7.0

<#
.SYNOPSIS
    GlazeWM Scratchpad Manager - Creates floating dropdown terminals and apps

.DESCRIPTION
    This script provides Hyprland-style scratchpad functionality for GlazeWM.
    It allows you to toggle floating windows (terminals, Discord, WhatsApp) that
    appear/hide on demand across any workspace.

.PARAMETER Name
    The scratchpad to toggle: 'hermes', 'chat', 'whatsapp', 'calendar', 'term', or 'arch'

.PARAMETER Logging
    Enable detailed logging for debugging purposes

.EXAMPLE
    scratchpad.ps1 term
    Toggles the default PowerShell scratchpad terminal

.EXAMPLE
    scratchpad.ps1 arch -Logging
    Toggles the Arch Linux scratchpad with logging enabled
#>

param(
    [Parameter(Mandatory=$true)]
    [ValidateSet('hermes', 'chat', 'whatsapp', 'calendar', 'term', 'arch')]
    [string]$Name,

    [Parameter(Mandatory=$false)]
    [switch]$Logging
)

# ============================================================================
# GLOBAL CONFIGURATION
# ============================================================================

$script:LoggingEnabled = $Logging

# Path for persistent window handle storage
$script:MarkerDirectory = "$env:TEMP\glazewm-scratchpad"

# Timing constants (in milliseconds) - trimmed for minimal latency
$script:Timings = @{
    FocusDelay   = 15    # Wait after focusing a window (GlazeWM focus is near-instant)
    MoveDelay    = 15    # Wait after moving a window
    PollInterval = 100   # Poll interval for new window detection
    MaxLaunchWait = 3000 # Maximum time to wait for a new window to appear
}

# ============================================================================
# LOGGING FUNCTIONS
# ============================================================================

<#
.SYNOPSIS
    Writes a timestamped log entry
.DESCRIPTION
    Logs messages to a file only if logging is enabled. This avoids I/O overhead
    in production use while allowing detailed debugging when needed.
#>
function Write-Log {
    param([string]$Message)

    if (-not $script:LoggingEnabled) { return }

    $timestamp = Get-Date -Format "yyyy-MM-dd HH:mm:ss"
    $logFile = "$env:USERPROFILE\.glzr\glazewm\scratchpad.log"

    "$timestamp - $Message" | Out-File -FilePath $logFile -Append -ErrorAction SilentlyContinue
}

# ============================================================================
# GLAZEWM QUERY FUNCTIONS
# ============================================================================

<#
.SYNOPSIS
    Retrieves the complete state of GlazeWM (windows and workspaces)
.DESCRIPTION
    Makes a single query to GlazeWM and returns both window and workspace data.
    This is the ONLY function that should call glazewm query — all other functions
    receive the state as a parameter to avoid redundant process spawns.
.RETURNS
    Hashtable containing: Windows, Workspaces, CurrentWorkspace
#>
function Get-GlazeWMState {
    try {
        $windowsResult = glazewm query windows | ConvertFrom-Json
        $workspacesResult = glazewm query workspaces | ConvertFrom-Json

        $currentWorkspace = ($workspacesResult.data.workspaces | Where-Object { $_.hasFocus -eq $true }).name

        return @{
            Windows = $windowsResult.data.windows
            Workspaces = $workspacesResult.data.workspaces
            CurrentWorkspace = $currentWorkspace
        }
    }
    catch {
        Write-Log "ERROR: Failed to query GlazeWM state - $_"
        return $null
    }
}

<#
.SYNOPSIS
    Executes a GlazeWM command with optional arguments
.DESCRIPTION
    Wrapper function for executing glazewm commands. Handles argument splatting
    and provides consistent logging.
#>
function Invoke-GlazeWMCommand {
    param(
        [string]$Subcommand,
        [Parameter(ValueFromRemainingArguments=$true)]
        [string[]]$Args
    )

    try {
        $fullCommand = "glazewm command $Subcommand"
        if ($Args) {
            $fullCommand += " " + ($Args -join " ")
        }
        Write-Log "Executing: $fullCommand"

        if ($Args) {
            $result = & glazewm command $Subcommand @Args 2>&1
        } else {
            $result = & glazewm command $Subcommand 2>&1
        }

        Write-Log "Result: $result"
        return $result
    }
    catch {
        Write-Log "ERROR: Command failed - $_"
        return $null
    }
}

# ============================================================================
# WORKSPACE FUNCTIONS (script-scope, not re-created per iteration)
# ============================================================================

<#
.SYNOPSIS
    Recursively checks if a window exists within a container tree
.DESCRIPTION
    GlazeWM organizes windows in a tree structure. This function traverses
    the container tree to find which workspace contains the target window.
    Defined at script scope (not inside a loop) for performance.
#>
function Test-WindowInContainer {
    param($container, $targetId)

    if ($container.id -eq $targetId) {
        return $true
    }

    if ($container.children) {
        foreach ($child in $container.children) {
            if (Test-WindowInContainer -container $child -targetId $targetId) {
                return $true
            }
        }
    }

    return $false
}

<#
.SYNOPSIS
    Determines which workspace contains a specific window
.DESCRIPTION
    Iterates through workspaces from a pre-fetched state to find which
    workspace contains the target window. Does NOT call glazewm query itself.

.PARAMETER State
    Pre-fetched GlazeWM state from Get-GlazeWMState

.PARAMETER WindowId
    The unique ID of the window to locate

.RETURNS
    The name of the workspace containing the window, or $null if not found
#>
function Get-WindowWorkspace {
    param(
        $State,
        [string]$WindowId
    )

    try {
        foreach ($workspace in $State.Workspaces) {
            if (Test-WindowInContainer -container $workspace -targetId $WindowId) {
                Write-Log "Window $WindowId found in workspace: $($workspace.name)"
                return $workspace.name
            }
        }

        Write-Log "WARNING: Could not determine workspace for window: $WindowId"
        return $null
    }
    catch {
        Write-Log "ERROR: Failed to get window workspace - $_"
        return $null
    }
}

# ============================================================================
# WINDOW TRACKING FUNCTIONS
# ============================================================================

<#
.SYNOPSIS
    Gets the path to the marker file for a scratchpad
.DESCRIPTION
    Marker files store window handles so we can track windows even after
    their titles change. Each scratchpad gets its own marker file.
#>
function Get-MarkerFilePath {
    param([string]$TitlePattern)

    $sanitized = $TitlePattern -replace '[^a-zA-Z0-9]', '_'
    return "$script:MarkerDirectory\$sanitized.txt"
}

<#
.SYNOPSIS
    Reads stored window handle from marker file (cached read)
.DESCRIPTION
    Reads the marker file once and returns the handle, or $null if not found.
#>
function Get-StoredHandle {
    param([string]$TitlePattern)

    $markerFile = Get-MarkerFilePath -TitlePattern $TitlePattern
    if (Test-Path $markerFile) {
        try {
            return [int](Get-Content $markerFile -Raw)
        }
        catch {
            Write-Log "WARNING: Could not parse stored handle from $markerFile"
            return $null
        }
    }
    return $null
}

<#
.SYNOPSIS
    Finds a scratchpad window even if its title has changed
.DESCRIPTION
    Uses a two-stage approach:
    1. Try to match by title pattern (fast, works for newly launched windows)
    2. Try to match by stored window handle (reliable, works after title changes)

    This solves the "dynamic title problem" where terminals change their title
    based on the running application (e.g., "scratch-term" -> "btop" -> "nvim")

.PARAMETER State
    Pre-fetched GlazeWM state (avoids redundant query)

.PARAMETER ProcessName
    The process name to search for (e.g., "WindowsTerminal")

.PARAMETER InitialTitlePattern
    The regex pattern for the initial title (e.g., "scratch-term")

.PARAMETER ClassName
    Optional window class filter for more precise matching

.RETURNS
    The window object if found, or $null if not found
#>
function Find-ScratchpadWindow {
    param(
        $State,
        [string]$ProcessName,
        [string]$InitialTitlePattern,
        [string]$ClassName = ""
    )

    try {
        Write-Log "Searching: Process=$ProcessName, Pattern=$InitialTitlePattern, Class=$ClassName"

        # Stage 1: Filter by process name and class
        $candidates = $State.Windows | Where-Object {
            $_.processName -eq $ProcessName
        }

        if ($ClassName) {
            $candidates = $candidates | Where-Object { $_.className -eq $ClassName }
        }

        $candidateCount = if ($candidates) { @($candidates).Count } else { 0 }
        Write-Log "Found $candidateCount candidate windows"

        # Stage 2: Try to match by title pattern (works for new windows)
        foreach ($candidate in $candidates) {
            Write-Log "Candidate: Title='$($candidate.title)', Handle=$($candidate.handle)"

            if ($candidate.title -match $InitialTitlePattern) {
                Write-Log "MATCH: Found by title pattern"
                return $candidate
            }
        }

        # Stage 3: Try to match by stored handle (works after title changes)
        $storedHandle = Get-StoredHandle -TitlePattern $InitialTitlePattern

        if ($storedHandle) {
            Write-Log "Checking stored handle: $storedHandle"

            $matchedWindow = $candidates | Where-Object { $_.handle -eq $storedHandle }

            if ($matchedWindow) {
                Write-Log "MATCH: Found by stored handle"
                return $matchedWindow
            }
            else {
                # Handle is stale (window was closed), clean it up
                Write-Log "Stored handle invalid, removing marker"
                $markerFile = Get-MarkerFilePath -TitlePattern $InitialTitlePattern
                Remove-Item $markerFile -Force -ErrorAction SilentlyContinue
            }
        }

        Write-Log "No scratchpad window found"
        return $null
    }
    catch {
        Write-Log "ERROR: Failed to find scratchpad window - $_"
        return $null
    }
}

<#
.SYNOPSIS
    Saves a window handle to a marker file for future lookups
.DESCRIPTION
    After launching a new scratchpad window, we save its handle so we can
    find it later even if the title changes.
#>
function Save-ScratchpadMarker {
    param(
        [string]$InitialTitlePattern,
        [int]$WindowHandle
    )

    try {
        if (-not (Test-Path $script:MarkerDirectory)) {
            New-Item -ItemType Directory -Path $script:MarkerDirectory -Force | Out-Null
        }

        $markerFile = Get-MarkerFilePath -TitlePattern $InitialTitlePattern
        $WindowHandle | Out-File -FilePath $markerFile -Force
        Write-Log "Saved handle marker: $WindowHandle -> $markerFile"
    }
    catch {
        Write-Log "ERROR: Failed to save marker - $_"
    }
}

# ============================================================================
# APP LAUNCH HELPER
# ============================================================================

<#
.SYNOPSIS
    Launches an application directly without a PowerShell wrapper process
.DESCRIPTION
    Detects the command type and launches directly:
    - URL protocols (discord://, whatsapp://, cron://) -> Start-Process directly
    - wt.exe commands -> Start-Process wt.exe with parsed args
    - Complex commands -> fallback to hidden PowerShell wrapper

    This eliminates the ~300-500ms PowerShell startup overhead for simple launches.
#>
function Start-ScratchpadApp {
    param([string]$LaunchCommand)

    try {
        # URL protocol handler (discord://, whatsapp://, cron://)
        if ($LaunchCommand -match '^\w+://') {
            Write-Log "Launching URL protocol: $LaunchCommand"
            Start-Process -FilePath $LaunchCommand
        }
        # Windows Terminal direct launch
        elseif ($LaunchCommand -match '^wt\.exe\s+(.+)') {
            $wtArgs = $Matches[1]
            Write-Log "Launching wt.exe with args: $wtArgs"
            Start-Process -FilePath "wt.exe" -ArgumentList $wtArgs
        }
        # Bare wt.exe (no args)
        elseif ($LaunchCommand -eq 'wt.exe') {
            Write-Log "Launching wt.exe (no args)"
            Start-Process -FilePath "wt.exe"
        }
        # Fallback: complex commands still use PowerShell wrapper
        else {
            Write-Log "Launching via PowerShell wrapper: $LaunchCommand"
            Start-Process -FilePath "powershell.exe" `
                          -ArgumentList "-Command", $LaunchCommand `
                          -WindowStyle Hidden
        }
    }
    catch {
        Write-Log "ERROR: Failed to launch application - $_"
    }
}

# ============================================================================
# CORE SCRATCHPAD LOGIC
# ============================================================================

<#
.SYNOPSIS
    Toggles a scratchpad window (show/hide)
.DESCRIPTION
    This is the main function that handles all scratchpad logic:

    Behavior:
    - If window doesn't exist: Launch it (with poll-based detection)
    - If window is focused: Hide it (minimize)
    - If window is hidden/on another workspace: Show it on current workspace

    New optimized workflow for cross-workspace movement:
    Instead of switching workspaces, we:
    1. Focus the window by container ID (brings it to focus)
    2. Move it to current workspace
    3. Toggle minimized state if needed

    This eliminates the visual artifact of workspace switching!

    Performance: Fetches GlazeWM state ONCE and passes it to all functions,
    eliminating redundant process spawns (6 queries -> 2 queries per toggle).
#>
function Toggle-ScratchpadWindow {
    param(
        [string]$ProcessName,
        [string]$LaunchCommand,
        [string]$TitlePattern = "",
        [string]$ClassName = ""
    )

    Write-Log "=== TOGGLE START: $ProcessName ==="

    # Get current GlazeWM state ONCE — pass to all downstream functions
    $state = Get-GlazeWMState
    if (-not $state) {
        Write-Log "ERROR: Could not get GlazeWM state"
        return
    }

    $currentWorkspace = $state.CurrentWorkspace
    Write-Log "Current workspace: $currentWorkspace"

    # Try to find existing scratchpad window (using shared state)
    $window = Find-ScratchpadWindow -State $state `
                                      -ProcessName $ProcessName `
                                      -InitialTitlePattern $TitlePattern `
                                      -ClassName $ClassName

    # ========================================================================
    # CASE 1: Window exists - toggle its visibility
    # ========================================================================
    if ($window) {
        Write-Log "Window found: ID=$($window.id), Title='$($window.title)', Focused=$($window.hasFocus), State=$($window.state.type)"

        $isFocused = $window.hasFocus
        $isMinimized = $window.state.type -eq "minimized"

        # Determine which workspace the window is currently on (using shared state)
        $windowWorkspace = Get-WindowWorkspace -State $state -WindowId $window.id
        Write-Log "Window workspace: $windowWorkspace"

        # --- Sub-case 1.1: Window is focused and visible -> Hide it ---
        if ($isFocused -and -not $isMinimized) {
            Write-Log "ACTION: Minimize focused window"
            Invoke-GlazeWMCommand "toggle-minimized"
        }

        # --- Sub-case 1.2: Window needs to be shown ---
        else {
            Write-Log "ACTION: Show/focus window"

            $needsMove = $windowWorkspace -and $windowWorkspace -ne $currentWorkspace

            # --- OPTIMIZED WORKFLOW ---
            # Instead of switching workspaces (old approach), we:
            # 1. Focus window by ID (GlazeWM handles the workspace switch internally)
            # 2. Move to current workspace immediately
            # 3. Toggle minimize if needed
            # This eliminates visible workspace switching artifacts!

            if ($needsMove) {
                Write-Log "OPTIMIZED: Window on different workspace, using direct move"

                # Step 1: Focus the window by container ID
                Write-Log "-> Focus window by ID"
                Invoke-GlazeWMCommand "focus" "--container-id" $window.id
                Start-Sleep -Milliseconds $script:Timings.FocusDelay

                # Step 2: Move to current workspace
                Write-Log "-> Move to workspace: $currentWorkspace"
                Invoke-GlazeWMCommand "move" "--workspace" $currentWorkspace
                Start-Sleep -Milliseconds $script:Timings.MoveDelay

                # Step 3: Switch back to target workspace
                Write-Log "-> Returning to target workspace"
                Invoke-GlazeWMCommand "focus" "--workspace" $currentWorkspace

                # Step 4: Toggle minimize if needed (unminimize it)
                if ($isMinimized) {
                    Write-Log "-> Unminimize"
                    Invoke-GlazeWMCommand "toggle-minimized"
                }
            }

            # --- Sub-case 1.2.2: Window is minimized on current workspace ---
            elseif ($isMinimized) {
                Write-Log "Simple case: Minimized on current workspace, unminimizing"
                Invoke-GlazeWMCommand "focus" "--container-id" $window.id
                Start-Sleep -Milliseconds $script:Timings.FocusDelay
                Invoke-GlazeWMCommand "toggle-minimized"
            }

            # --- Sub-case 1.2.3: Window just needs focus ---
            else {
                Write-Log "Simple case: Just focusing"
                Invoke-GlazeWMCommand "focus" "--container-id" $window.id
            }
        }
    }

    # ========================================================================
    # CASE 2: Window doesn't exist - launch it with poll-based detection
    # ========================================================================
    else {
        Write-Log "Window not found, launching new instance"
        Write-Log "Command: $LaunchCommand"

        try {
            # Launch the application directly (no PowerShell wrapper for simple commands)
            Start-ScratchpadApp -LaunchCommand $LaunchCommand

            # Poll for the new window instead of fixed sleep
            # Checks every 100ms, exits early when found, max 3 seconds
            $elapsed = 0
            $newWindow = $null

            while ($elapsed -lt $script:Timings.MaxLaunchWait) {
                Start-Sleep -Milliseconds $script:Timings.PollInterval
                $elapsed += $script:Timings.PollInterval

                $pollState = Get-GlazeWMState
                $newWindow = Find-ScratchpadWindow -State $pollState `
                                                    -ProcessName $ProcessName `
                                                    -InitialTitlePattern $TitlePattern `
                                                    -ClassName $ClassName

                if ($newWindow) {
                    Write-Log "Window detected after ${elapsed}ms"
                    break
                }
            }

            if ($newWindow) {
                Save-ScratchpadMarker -InitialTitlePattern $TitlePattern `
                                       -WindowHandle $newWindow.handle
                Write-Log "New window tracked: Handle=$($newWindow.handle)"
            }
            else {
                Write-Log "WARNING: Could not find newly launched window after ${elapsed}ms"
            }
        }
        catch {
            Write-Log "ERROR: Failed to launch application - $_"
        }
    }

    Write-Log "=== TOGGLE END ==="
}

# ============================================================================
# MAIN EXECUTION
# ============================================================================

Write-Log "========================================="
Write-Log "Script started: $Name"
Write-Log "========================================="

# Route to appropriate scratchpad based on parameter
switch ($Name) {
    'hermes' {
        # Hermes Agent — direct URL protocol launch (no PowerShell wrapper)
        Toggle-ScratchpadWindow -ProcessName "Hermes" `
                                -LaunchCommand "hermes://"
    }

    'chat' {
        # Discord scratchpad — direct URL protocol launch
        Toggle-ScratchpadWindow -ProcessName "Discord" `
                                -LaunchCommand "discord://"
    }

    'whatsapp' {
        # WhatsApp scratchpad — direct URL protocol launch
        Toggle-ScratchpadWindow -ProcessName "WhatsApp" `
                                -LaunchCommand "whatsapp://"
    }

    'calendar' {
        # Notion Calendar scratchpad — direct URL protocol launch
        Toggle-ScratchpadWindow -ProcessName "Notion Calendar" `
                                -LaunchCommand "cron://"
    }

    'term' {
        # Default PowerShell terminal scratchpad
        Toggle-ScratchpadWindow -ProcessName "WindowsTerminal" `
                                -LaunchCommand "wt.exe --title scratch-term" `
                                -TitlePattern "scratch-term" `
                                -ClassName "CASCADIA_HOSTING_WINDOW_CLASS"
    }

    'arch' {
        # Arch Linux WSL terminal scratchpad
        Toggle-ScratchpadWindow -ProcessName "WindowsTerminal" `
                                -LaunchCommand "wt.exe -p Arch --title scratch-arch" `
                                -TitlePattern "scratch-arch" `
                                -ClassName "CASCADIA_HOSTING_WINDOW_CLASS"
    }
}

Write-Log "Script completed successfully"
