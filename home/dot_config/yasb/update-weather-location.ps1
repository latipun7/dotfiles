#Requires -Version 7.0

<#
.SYNOPSIS
    Automatically updates YASB_WEATHER_LOCATION environment variable with current location.

.DESCRIPTION
    This script attempts to get the current location using multiple methods in order of accuracy:
    1. Windows Location API (most accurate)
    2. IP-based geolocation (reliable fallback)
    3. Last known location from environment variable
    4. Hard-coded default location (Yogyakarta, Indonesia)

    On first run, it sets up a scheduled task to run automatically on startup and every 5 hours.
    All location updates are logged with reverse geocoding information.

.NOTES
    File Name      : update-weather-location.ps1
    Author         : Auto-generated
    Prerequisite   : PowerShell 7.0 or higher, Administrator rights for scheduled task
    Location       : ~/.config/yasb/update-weather-location.ps1
#>

# ============================================================================
# CONFIGURATION
# ============================================================================

$script:CONFIG = @{
    # Default fallback location (Yogyakarta, Indonesia)
    DefaultLatitude  = -7.715975
    DefaultLongitude = 110.306717

    # Environment variable name
    EnvVarName = "YASB_WEATHER_LOCATION"

    # Log file configuration
    LogPath = "$env:USERPROFILE\.config\yasb\location.log"
    MaxLogLines = 500

    # Scheduled task configuration
    TaskName = "YASB-Weather-Location-Updater"
    TaskPath = "\YASB\"
    UpdateIntervalHours = 5
    TaskTimeoutMinutes = 5
    TaskRetryIntervalMinutes = 60

    # API timeout in seconds
    ApiTimeout = 10
}

# ============================================================================
# LOGGING FUNCTIONS
# ============================================================================

function Write-Log {
    <#
    .SYNOPSIS
        Writes a log entry to the log file and optionally to console.
    #>
    param(
        [Parameter(Mandatory=$true)]
        [string]$Message,

        [Parameter(Mandatory=$false)]
        [ValidateSet('INFO', 'WARN', 'ERROR', 'SUCCESS')]
        [string]$Level = 'INFO'
    )

    # Create log directory if it doesn't exist
    $logDir = Split-Path -Parent $script:CONFIG.LogPath
    if (-not (Test-Path $logDir)) {
        New-Item -ItemType Directory -Path $logDir -Force | Out-Null
    }

    # Format log entry
    $timestamp = Get-Date -Format "yyyy-MM-dd HH:mm:ss"
    $logEntry = "[$timestamp] [$Level] $Message"

    # Write to log file
    Add-Content -Path $script:CONFIG.LogPath -Value $logEntry -Encoding UTF8

    # Trim log file to max lines
    if (Test-Path $script:CONFIG.LogPath) {
        $lines = Get-Content $script:CONFIG.LogPath
        if ($lines.Count -gt $script:CONFIG.MaxLogLines) {
            $lines | Select-Object -Last $script:CONFIG.MaxLogLines | Set-Content $script:CONFIG.LogPath -Encoding UTF8
        }
    }

    # Echo to console if running interactively (not from scheduled task)
    if ([Environment]::UserInteractive -and -not $env:YASB_SCHEDULED_RUN) {
        $color = switch ($Level) {
            'INFO'    { 'White' }
            'SUCCESS' { 'Green' }
            'WARN'    { 'Yellow' }
            'ERROR'   { 'Red' }
        }
        Write-Host $logEntry -ForegroundColor $color
    }
}

# ============================================================================
# REVERSE GEOCODING
# ============================================================================

function Get-ReverseGeocode {
    <#
    .SYNOPSIS
        Converts latitude/longitude to human-readable location (City, Region, Country).
    #>
    param(
        [Parameter(Mandatory=$true)]
        [double]$Latitude,

        [Parameter(Mandatory=$true)]
        [double]$Longitude
    )

    try {
        # Using Nominatim (OpenStreetMap) for reverse geocoding
        $url = "https://nominatim.openstreetmap.org/reverse?format=json&lat=$Latitude&lon=$Longitude&zoom=10"

        $response = Invoke-RestMethod -Uri $url -Method Get -TimeoutSec $script:CONFIG.ApiTimeout -Headers @{
            'User-Agent' = 'YASB-Weather-Location-Updater/1.0'
        }

        # Extract location components
        $address = $response.address

        # Use property access with fallback
        $city     = $address.city ?? $address.town ?? $address.village ?? $address.hamlet ?? "Unknown"
        $region   = $address.state ?? $address.county ?? "Unknown"
        $country  = $address.country ?? "Unknown"

        return "$city, $region, $country"
    }
    catch {
        Write-Log "Reverse geocoding failed: $($_.Exception.Message)" -Level WARN
        return "Unknown Location"
    }
}

# ============================================================================
# LOCATION DETECTION METHODS
# ============================================================================

function Get-WindowsLocation {
    <#
    .SYNOPSIS
        Attempts to get precise location using the reliable .NET Framework GeoCoordinateWatcher.
    #>
    try {
        Write-Log "Attempting to get location from Windows Location API (using .NET GeoCoordinateWatcher)..."

        # Load the required .NET assembly
        Add-Type -AssemblyName System.Device -ErrorAction Stop

        # Create the GeoCoordinateWatcher object and set the desired accuracy in the constructor
        # FIX: Setting DesiredAccuracy in the constructor avoids the ReadOnly property error.
        $GeoWatcher = New-Object System.Device.Location.GeoCoordinateWatcher([System.Device.Location.GeoPositionAccuracy]::High)

        # Start the watcher
        $GeoWatcher.Start() | Out-Null

        # Wait for the service to be Ready (up to API Timeout)
        $Timeout = $script:CONFIG.ApiTimeout * 10 # 100ms checks
        while (($GeoWatcher.Status -ne 'Ready') -and ($Timeout -gt 0)) {
            Start-Sleep -Milliseconds 100
            $Timeout--
        }

        if ($GeoWatcher.Status -eq 'Ready') {
            $Location = $GeoWatcher.Position.Location

            # Check for invalid coordinates (e.g., failed to initialize fully)
            if ($Location.Latitude -eq 0 -and $Location.Longitude -eq 0) {
                 Write-Log "Windows Location API returned (0,0) coordinates or inaccurate data." -Level WARN
                 return $null
            }

            $lat = [Math]::Round($Location.Latitude, 6)
            $lon = [Math]::Round($Location.Longitude, 6)

            Write-Log "Windows Location API successful: $lat,$lon (Accuracy: $($Location.HorizontalAccuracy)m)" -Level SUCCESS

            return @{
                Latitude = $lat
                Longitude = $lon
                Source = "Windows Location API"
            }
        }
        elseif ($GeoWatcher.Permission -eq 'Denied') {
            Write-Log "Location access denied. Check Settings > Privacy & security > Location." -Level ERROR
            return $null
        }
        else {
            Write-Log "Windows Location API failed to become Ready. Final Status: $($GeoWatcher.Status)" -Level WARN
            return $null
        }

    }
    catch {
        Write-Log "Windows Location API failed: $($_.Exception.Message)" -Level WARN
        return $null
    }
    finally {
        # Always stop the watcher to release resources
        if ($GeoWatcher) {
            $GeoWatcher.Stop()
        }
    }
}

function Get-IPBasedLocation {
    <#
    .SYNOPSIS
        Gets location based on public IP address using ip-api.com (free, no key required).
    #>
    try {
        Write-Log "Attempting to get location from IP geolocation..."

        # Using ip-api.com (free, no authentication required)
        $url = "http://ip-api.com/json/?fields=status,lat,lon,city,regionName,country"

        $response = Invoke-RestMethod -Uri $url -Method Get -TimeoutSec $script:CONFIG.ApiTimeout

        if ($response.status -eq "success") {
            $lat = [Math]::Round($response.lat, 6)
            $lon = [Math]::Round($response.lon, 6)

            Write-Log "IP-based location successful: $lat,$lon ($($response.city), $($response.regionName), $($response.country))" -Level SUCCESS

            return @{
                Latitude = $lat
                Longitude = $lon
                Source = "IP Geolocation"
            }
        }
        else {
            Write-Log "IP geolocation returned unsuccessful status" -Level WARN
            return $null
        }
    }
    catch {
        Write-Log "IP-based location failed: $($_.Exception.Message)" -Level WARN
        return $null
    }
}

function Get-LastKnownLocation {
    <#
    .SYNOPSIS
        Retrieves the last known location from the environment variable.
    #>
    try {
        $lastLocation = [Environment]::GetEnvironmentVariable($script:CONFIG.EnvVarName, [EnvironmentVariableTarget]::User)

        if ($lastLocation -and $lastLocation -match '^-?\d+\.?\d*,-?\d+\.?\d*$') {
            $coords = $lastLocation -split ','
            Write-Log "Using last known location: $lastLocation" -Level INFO

            return @{
                Latitude = [double]$coords[0]
                Longitude = [double]$coords[1]
                Source = "Last Known Location"
            }
        }
        else {
            Write-Log "No valid last known location found" -Level WARN
            return $null
        }
    }
    catch {
        Write-Log "Failed to get last known location: $($_.Exception.Message)" -Level WARN
        return $null
    }
}

function Get-DefaultLocation {
    <#
    .SYNOPSIS
        Returns the hard-coded default location (Yogyakarta, Indonesia).
    #>
    Write-Log "Using default hard-coded location: $($script:CONFIG.DefaultLatitude),$($script:CONFIG.DefaultLongitude)" -Level INFO

    return @{
        Latitude = $script:CONFIG.DefaultLatitude
        Longitude = $script:CONFIG.DefaultLongitude
        Source = "Default Location (Yogyakarta)"
    }
}

# ============================================================================
# LOCATION UPDATE FUNCTION
# ============================================================================

function Update-WeatherLocation {
    <#
    .SYNOPSIS
        Main function to detect location and update environment variable.
    #>
    Write-Log "========== Location Update Started ==========" -Level INFO

    # Try location methods in order of preference
    $location = $null

    # Method 1: Windows Location API
    $location = Get-WindowsLocation

    # Method 2: IP-based location
    if (-not $location) {
        $location = Get-IPBasedLocation
    }

    # Method 3: Last known location
    if (-not $location) {
        $location = Get-LastKnownLocation
    }

    # Method 4: Default location
    if (-not $location) {
        $location = Get-DefaultLocation
    }

    # Format location string
    $locationString = "$($location.Latitude),$($location.Longitude)"

    # Get human-readable location
    $readableLocation = Get-ReverseGeocode -Latitude $location.Latitude -Longitude $location.Longitude

    # Update environment variable
    try {
        [Environment]::SetEnvironmentVariable(
            $script:CONFIG.EnvVarName,
            $locationString,
            [EnvironmentVariableTarget]::User
        )

        Write-Log "Location updated successfully!" -Level SUCCESS
        Write-Log "Source: $($location.Source)" -Level INFO
        Write-Log "Coordinates: $locationString" -Level INFO
        Write-Log "Location: $readableLocation" -Level INFO
        Write-Log "Environment variable '$($script:CONFIG.EnvVarName)' updated" -Level SUCCESS
    }
    catch {
        Write-Log "Failed to update environment variable: $($_.Exception.Message)" -Level ERROR
    }

    Write-Log "========== Location Update Completed ==========" -Level INFO
}

# ============================================================================
# SCHEDULED TASK SETUP (PowerShell 7 Native)
# ============================================================================

function Install-ScheduledTask {
    <#
    .SYNOPSIS
        Creates or updates the scheduled task for automatic location updates.
    #>

    # Check if running with administrator privileges
    $isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)

    if (-not $isAdmin) {
        Write-Log "Administrator privileges required to create scheduled task" -Level WARN
        Write-Host "`nTo set up automatic updates, please run this script as Administrator." -ForegroundColor Yellow
        Write-Host "Right-click PowerShell 7 and select 'Run as Administrator', then run the script again." -ForegroundColor Yellow
        return $false
    }

    Write-Log "Setting up scheduled task..." -Level INFO

    try {
        # Get current user
        $currentUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name

        # Define script path
        $scriptPath = $PSCommandPath

        # Find pwsh.exe path
        $pwshPath = (Get-Command pwsh -ErrorAction SilentlyContinue).Source
        if (-not $pwshPath) {
            $pwshPath = "C:\Program Files\PowerShell\7\pwsh.exe"
        }

        # Build the XML for the scheduled task manually (PS7 native approach)
        $taskXml = @"
<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>Automatically updates YASB weather location using Windows Location API or IP geolocation</Description>
  </RegistrationInfo>
  <Triggers>
    <BootTrigger>
      <StartBoundary>2000-01-01T00:00:00</StartBoundary>
      <Enabled>true</Enabled>
    </BootTrigger>
    <TimeTrigger>
      <StartBoundary>2000-01-01T00:00:00</StartBoundary>
      <Repetition>
        <Interval>PT$($script:CONFIG.UpdateIntervalHours)H</Interval>
        <StopAtDurationEnd>false</StopAtDurationEnd>
      </Repetition>
      <Enabled>true</Enabled>
    </TimeTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>$currentUser</UserId>
      <LogonType>S4U</LogonType>
      <RunLevel>HighestAvailable</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>false</WakeToRun>
    <ExecutionTimeLimit>PT$($script:CONFIG.TaskTimeoutMinutes)M</ExecutionTimeLimit>
    <Priority>7</Priority>
    <RestartOnFailure>
      <Interval>PT$($script:CONFIG.TaskRetryIntervalMinutes)M</Interval>
      <Count>999</Count>
    </RestartOnFailure>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>$pwshPath</Command>
      <Arguments>-WindowStyle Hidden -NonInteractive -ExecutionPolicy Bypass -File "$scriptPath"</Arguments>
    </Exec>
  </Actions>
</Task>
"@

        # Save XML to temp file
        $tempXmlPath = [System.IO.Path]::GetTempFileName()
        $taskXml | Out-File -FilePath $tempXmlPath -Encoding unicode -Force

        # Use schtasks.exe to register the task
        $taskFullPath = "$($script:CONFIG.TaskPath)$($script:CONFIG.TaskName)"

        # Delete existing task if it exists
        & schtasks.exe /Delete /TN $taskFullPath /F 2>$null

        # Register new task
        $result = & schtasks.exe /Create /TN $taskFullPath /XML $tempXmlPath /F

        # Clean up temp file
        Remove-Item $tempXmlPath -Force -ErrorAction SilentlyContinue

        if ($LASTEXITCODE -eq 0) {
            Write-Log "Scheduled task created successfully!" -Level SUCCESS
            Write-Log "Task Name: $taskFullPath" -Level INFO
            Write-Log "Schedule: At startup + every $($script:CONFIG.UpdateIntervalHours) hours" -Level INFO
            Write-Log "PowerShell: $pwshPath" -Level INFO
            Write-Log "Task will run hidden in background" -Level INFO
            return $true
        }
        else {
            Write-Log "schtasks.exe failed with exit code: $LASTEXITCODE" -Level ERROR
            Write-Log "Output: $result" -Level ERROR
            return $false
        }
    }
    catch {
        Write-Log "Failed to create scheduled task: $($_.Exception.Message)" -Level ERROR
        return $false
    }
}

function Test-ScheduledTaskExists {
    <#
    .SYNOPSIS
        Checks if the scheduled task already exists.
    #>
    try {
        $taskFullPath = "$($script:CONFIG.TaskPath)$($script:CONFIG.TaskName)"
        $result = & schtasks.exe /Query /TN $taskFullPath 2>$null
        return $LASTEXITCODE -eq 0
    }
    catch {
        return $false
    }
}

# ============================================================================
# MAIN EXECUTION
# ============================================================================

# Set environment variable to indicate scheduled run (prevents console output)
if ($args -contains "-Scheduled") {
    $env:YASB_SCHEDULED_RUN = "1"
}

# Display banner if running interactively
if ([Environment]::UserInteractive -and -not $env:YASB_SCHEDULED_RUN) {
    Write-Host @"

╔═══════════════════════════════════════════════════════════════╗
║         YASB Weather Location Updater v1.0                    ║
║         Automatic location detection for YASB                 ║
╚═══════════════════════════════════════════════════════════════╝

"@ -ForegroundColor Cyan

    # Show PowerShell version info
    $psVersion = "$($PSVersionTable.PSVersion.Major).$($PSVersionTable.PSVersion.Minor).$($PSVersionTable.PSVersion.Patch)"
    Write-Host "PowerShell: Core $psVersion" -ForegroundColor Gray
    Write-Host ""
}

# Check if scheduled task exists
$taskExists = Test-ScheduledTaskExists

# If task doesn't exist and running interactively, offer to set it up
if (-not $taskExists -and [Environment]::UserInteractive -and -not $env:YASB_SCHEDULED_RUN) {
    Write-Host "Scheduled task not found. Setting up automatic updates..." -ForegroundColor Yellow
    Write-Host ""

    $success = Install-ScheduledTask

    if ($success) {
        Write-Host "`n✓ Scheduled task installed successfully!" -ForegroundColor Green
        Write-Host "Location will now update automatically:" -ForegroundColor Green
        Write-Host "  • On every system startup" -ForegroundColor White
        Write-Host "  • Every $($script:CONFIG.UpdateIntervalHours) hours while system is running" -ForegroundColor White
        Write-Host ""
    }
}

# Perform location update
Update-WeatherLocation

# Display completion message if running interactively
if ([Environment]::UserInteractive -and -not $env:YASB_SCHEDULED_RUN) {
    Write-Host "`n✓ Location update completed!" -ForegroundColor Green
    Write-Host "Environment variable '$($script:CONFIG.EnvVarName)' has been updated." -ForegroundColor White
    Write-Host "Log file: $($script:CONFIG.LogPath)" -ForegroundColor Gray
    Write-Host ""
}
