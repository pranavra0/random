
local mp = require "mp"
local utils = require "mp.utils"
local options = require "mp.options"

local ok, input = pcall(require, "mp.input")
if not ok then
    mp.msg.error("minimal-file-browser requires an mpv build with mp.input.select")
    mp.osd_message("Minimal file browser requires a newer mpv build", 4)
    return
end

local opts = {
    key = "Ctrl+o",
    start_dir = "~/Downloads",
    playlist_mode = "same", -- no, filter, or same
    extensions = "mkv,mp4,m4v,webm,avi,mov,mpg,mpeg,ts,m2ts,mts,ogm,ogv,flv,wmv,asf,vob,3gp",
    show_hidden = false,
    show_all_files = false,
    font_size = 20,
    background_alpha = 105,
    corner_radius = 4,
}

options.read_options(opts, "minimal-file-browser")

local extension_set = {}
for ext in opts.extensions:gmatch("[^,%s]+") do
    extension_set[ext:lower():gsub("^%.", "")] = true
end

local last_dir = nil

local function is_url(path)
    return path and path:match("^%a[%w+.-]*://") ~= nil
end

local function is_absolute(path)
    if not path or path == "" then
        return false
    end
    return path:sub(1, 1) == "/"
        or path:match("^%a:[/\\]") ~= nil
        or path:sub(1, 2) == "\\\\"
end

local function expand_tilde(path)
    if not path then
        return nil
    end

    local home = os.getenv("HOME")
    if not home or home == "" then
        return path
    end

    if path == "~" then
        return home
    elseif path:sub(1, 2) == "~/" then
        return utils.join_path(home, path:sub(3))
    end

    return path
end

local function normalize_path(path)
    if not path or path == "" then
        return nil
    end

    local success, normalized = pcall(mp.command_native, { "normalize-path", path })
    if success and type(normalized) == "string" and normalized ~= "" then
        return normalized
    end

    return path
end

local function absolute_local_path(path)
    if not path or path == "" then
        return nil
    end

    if path:sub(1, 7) == "file://" then
        path = path:sub(8)
    elseif is_url(path) then
        return nil
    end

    path = expand_tilde(path)
    if not is_absolute(path) then
        path = utils.join_path(utils.getcwd() or ".", path)
    end

    return normalize_path(path)
end

local function current_file_path()
    local path = absolute_local_path(mp.get_property("path"))
    local info = path and utils.file_info(path)
    if info and info.is_file then
        return path
    end
    return nil
end

local function current_file_dir()
    local path = current_file_path()
    if not path then
        return nil
    end

    local dir = select(1, utils.split_path(path))
    return normalize_path(dir)
end

local function display_path(path)
    local home = os.getenv("HOME")
    if home and home ~= "" and path:sub(1, #home) == home then
        local following = path:sub(#home + 1, #home + 1)
        if following == "" or following == "/" then
            return "~" .. path:sub(#home + 1)
        end
    end
    return path
end

local function natural_key(name)
    return name:lower():gsub("(%d+)", function(digits)
        local normalized = digits:gsub("^0+", "")
        if normalized == "" then
            normalized = "0"
        end
        return "\1" .. string.format("%08d", #normalized) .. normalized .. "\2"
    end)
end

local function media_file(name)
    if opts.show_all_files then
        return true
    end

    local ext = name:match("%.([^./]+)$")
    return ext ~= nil and extension_set[ext:lower()] == true
end

local function sorted_entries(path)
    local names, err = utils.readdir(path, "normal")
    if not names then
        return nil, err
    end

    local dirs = {}
    local files = {}

    for _, name in ipairs(names) do
        if opts.show_hidden or name:sub(1, 1) ~= "." then
            local full_path = utils.join_path(path, name)
            local info = utils.file_info(full_path)

            if info and info.is_dir then
                dirs[#dirs + 1] = {
                    kind = "dir",
                    name = name,
                    path = normalize_path(full_path),
                    sort_key = natural_key(name),
                }
            elseif info and info.is_file and media_file(name) then
                files[#files + 1] = {
                    kind = "file",
                    name = name,
                    path = normalize_path(full_path),
                    sort_key = natural_key(name),
                }
            end
        end
    end

    local function compare(a, b)
        if a.sort_key == b.sort_key then
            return a.name < b.name
        end
        return a.sort_key < b.sort_key
    end

    table.sort(dirs, compare)
    table.sort(files, compare)

    return dirs, files
end

local function usable_directory(path)
    local resolved = absolute_local_path(path)
    local info = resolved and utils.file_info(resolved)
    if info and info.is_dir then
        return resolved
    end
    return nil
end

local function choose_start_directory()
    local candidates = {
        current_file_dir(),
        last_dir,
        opts.start_dir,
        os.getenv("HOME"),
        utils.getcwd(),
    }

    for _, candidate in ipairs(candidates) do
        local dir = usable_directory(candidate)
        if dir then
            return dir
        end
    end

    return "/"
end

local open_browser

open_browser = function(requested_path)
    local path = requested_path and usable_directory(requested_path) or choose_start_directory()
    if not path then
        mp.osd_message("Folder is unavailable", 3)
        return
    end

    last_dir = path

    local dirs, files_or_error = sorted_entries(path)
    if not dirs then
        mp.msg.error("Cannot read directory: " .. tostring(files_or_error))
        mp.osd_message("Cannot read folder:\n" .. display_path(path), 4)
        return
    end

    local files = files_or_error
    local entries = {}
    local labels = {}
    local default_item = 1
    local current = current_file_path()

    local parent = normalize_path(utils.join_path(path, ".."))
    if parent and parent ~= path then
        entries[#entries + 1] = { kind = "dir", path = parent, name = ".." }
        labels[#labels + 1] = "../"
    end

    for _, entry in ipairs(dirs) do
        entries[#entries + 1] = entry
        labels[#labels + 1] = entry.name .. "/"
    end

    for _, entry in ipairs(files) do
        entries[#entries + 1] = entry
        labels[#labels + 1] = entry.name
        if current and entry.path == current then
            default_item = #entries
        end
    end

    if #entries == 0 then
        mp.osd_message("No folders or media files here", 3)
        return
    end

    input.select({
        prompt = "Open: " .. display_path(path),
        items = labels,
        default_item = default_item,
        keep_open = true,
        console_opt_overrides = {
            font_size = opts.font_size,
            border_size = 1,
            background_alpha = opts.background_alpha,
            gap = 0.08,
            padding = 12,
            menu_outline_size = 0,
            corner_radius = opts.corner_radius,
            margin_x = 24,
            margin_y = 24,
            focused_color = "#111111",
            focused_back_color = "#FFFFFF",
            match_color = "#AAAAAA",
        },
        submit = function(index)
            local entry = entries[index]
            if not entry then
                return
            end

            if entry.kind == "dir" then
                open_browser(entry.path)
                return
            end

            input.terminate()

            if opts.playlist_mode == "same" or opts.playlist_mode == "filter" or opts.playlist_mode == "no" then
                local success, err = mp.set_property("options/autocreate-playlist", opts.playlist_mode)
                if not success then
                    mp.msg.warn("Could not set autocreate-playlist: " .. tostring(err))
                end
            end

            mp.commandv("loadfile", entry.path, "replace")
        end,
    })
end

mp.add_key_binding(opts.key, "browse", function()
    open_browser(nil)
end)

mp.register_script_message("browse-path", function(path)
    open_browser(path)
end)
