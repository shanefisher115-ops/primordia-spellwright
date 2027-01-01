#pragma once
#include "PrimordiaCastLane.h"
#include <fstream>
#include <iostream>
#include <stdexcept>
#include <vulkan/vulkan.h>

namespace CastLane
{
inline void Check(VkResult code)
{
    if (code != VK_SUCCESS)
        throw std::runtime_error("Vulkan " + std::to_string(code));
}
class Vulkan
{
    VkInstance instance{};
    VkPhysicalDevice gpu{};
    VkDevice device{};
    VkQueue queue{};
    VkCommandPool pool{};
    VkCommandBuffer cmd{};
    VkBuffer host{}, ssbo{};
    VkDeviceMemory mapped{}, local{};
    VkDescriptorPool descriptors{};
    VkDescriptorSetLayout layout{};
    VkPipelineLayout pipelineLayout{};
    VkDescriptorSet set{};
    VkPipeline pipeline{};
    VkShaderModule shader{};
    VkSemaphore timeline{};
    Ticket tick = 0;
    Word capacity;
    bool stats = false, budget = false;
    void Telemetry(const char *phase)
    {
        std::cout << phase;
        if (stats)
        {
            auto info = reinterpret_cast<PFN_vkGetShaderInfoAMD>(vkGetDeviceProcAddr(device, "vkGetShaderInfoAMD"));
            VkShaderStatisticsInfoAMD data{};
            size_t len = sizeof(data);
            if (info && info(device, pipeline, VK_SHADER_STAGE_COMPUTE_BIT, VK_SHADER_INFO_TYPE_STATISTICS_AMD, &len,
                             &data) == VK_SUCCESS)
                std::cout << " scratch_bytes=" << data.resourceUsage.scratchMemUsageInBytes
                          << " lds_bytes=" << data.resourceUsage.ldsUsageSizeInBytes;
            else
                std::cout << " scratch_unavailable";
        }
        if (budget)
        {
            VkPhysicalDeviceMemoryBudgetPropertiesEXT b{VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_MEMORY_BUDGET_PROPERTIES_EXT};
            VkPhysicalDeviceMemoryProperties2 m{VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_MEMORY_PROPERTIES_2, &b};
            vkGetPhysicalDeviceMemoryProperties2(gpu, &m);
            for (Word i = 0; i < m.memoryProperties.memoryHeapCount; i++)
                std::cout << " heap" << i << "=" << b.heapUsage[i] << "/" << b.heapBudget[i];
        }
        std::cout << std::endl;
    }
    void Buffer(VkBuffer &buf, VkDeviceMemory &mem, VkMemoryPropertyFlags flags, bool storage)
    {
        VkBufferCreateInfo ci{VK_STRUCTURE_TYPE_BUFFER_CREATE_INFO};
        ci.size = capacity * sizeof(Slot);
        ci.usage = VK_BUFFER_USAGE_TRANSFER_SRC_BIT | VK_BUFFER_USAGE_TRANSFER_DST_BIT;
        if (storage)
            ci.usage |= VK_BUFFER_USAGE_STORAGE_BUFFER_BIT;
        Check(vkCreateBuffer(device, &ci, nullptr, &buf));
        VkMemoryRequirements req;
        vkGetBufferMemoryRequirements(device, buf, &req);
        VkPhysicalDeviceMemoryProperties props;
        vkGetPhysicalDeviceMemoryProperties(gpu, &props);
        for (Word i = 0; i < props.memoryTypeCount; i++)
        {
            if ((req.memoryTypeBits & (1u << i)) && (props.memoryTypes[i].propertyFlags & flags) == flags)
            {
                VkMemoryAllocateInfo ai{VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_INFO, nullptr, req.size, i};
                Check(vkAllocateMemory(device, &ai, nullptr, &mem));
                Check(vkBindBufferMemory(device, buf, mem, 0));
                return;
            }
        }
        throw std::runtime_error("memory type");
    }

  public:
    Slot *slots = nullptr;
    Vulkan() = default;
    Vulkan(const Vulkan &) = delete;
    Vulkan &operator=(const Vulkan &) = delete;
    void Init(Tier tier, const char *path)
    {
        capacity = Word(tier);
        VkApplicationInfo app{VK_STRUCTURE_TYPE_APPLICATION_INFO};
        app.apiVersion = VK_API_VERSION_1_2;
        VkInstanceCreateInfo ic{VK_STRUCTURE_TYPE_INSTANCE_CREATE_INFO};
        ic.pApplicationInfo = &app;
        Check(vkCreateInstance(&ic, nullptr, &instance));
        Word n = 0;
        Check(vkEnumeratePhysicalDevices(instance, &n, nullptr));
        std::vector<VkPhysicalDevice> devices(n);
        Check(vkEnumeratePhysicalDevices(instance, &n, devices.data()));
        for (auto d : devices)
        {
            VkPhysicalDeviceProperties p;
            vkGetPhysicalDeviceProperties(d, &p);
            if (p.deviceType == VK_PHYSICAL_DEVICE_TYPE_INTEGRATED_GPU && p.vendorID == 0x1002)
            {
                gpu = d;
                std::cout << p.deviceName << " device=" << p.deviceID << " driver=" << p.driverVersion << std::endl;
                break;
            }
        }
        if (!gpu)
            throw std::runtime_error("AMD integrated GPU unavailable");
        vkGetPhysicalDeviceQueueFamilyProperties(gpu, &n, nullptr);
        std::vector<VkQueueFamilyProperties> queues(n);
        vkGetPhysicalDeviceQueueFamilyProperties(gpu, &n, queues.data());
        Word family = 0;
        while (family < n && !(queues[family].queueFlags & VK_QUEUE_COMPUTE_BIT))
            ++family;
        if (family == n)
            throw std::runtime_error("compute queue");
        Check(vkEnumerateDeviceExtensionProperties(gpu, nullptr, &n, nullptr));
        std::vector<VkExtensionProperties> extensions(n);
        Check(vkEnumerateDeviceExtensionProperties(gpu, nullptr, &n, extensions.data()));
        std::vector<const char *> names;
        for (auto &e : extensions)
        {
            if (!strcmp(e.extensionName, VK_AMD_SHADER_INFO_EXTENSION_NAME))
            {
                stats = true;
                names.push_back(e.extensionName);
            }
            if (!strcmp(e.extensionName, VK_EXT_MEMORY_BUDGET_EXTENSION_NAME))
            {
                budget = true;
                names.push_back(e.extensionName);
            }
        }
        float priority = 1;
        VkDeviceQueueCreateInfo q{VK_STRUCTURE_TYPE_DEVICE_QUEUE_CREATE_INFO, nullptr, 0, family, 1, &priority};
        VkPhysicalDeviceTimelineSemaphoreFeatures feature{VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_TIMELINE_SEMAPHORE_FEATURES,
                                                          nullptr, VK_TRUE};
        VkDeviceCreateInfo dc{VK_STRUCTURE_TYPE_DEVICE_CREATE_INFO, &feature, 0, 1, &q};
        dc.enabledExtensionCount = Word(names.size());
        dc.ppEnabledExtensionNames = names.data();
        Check(vkCreateDevice(gpu, &dc, nullptr, &device));
        vkGetDeviceQueue(device, family, 0, &queue);
        Buffer(host, mapped,
               VK_MEMORY_PROPERTY_HOST_VISIBLE_BIT | VK_MEMORY_PROPERTY_HOST_COHERENT_BIT |
                   VK_MEMORY_PROPERTY_HOST_CACHED_BIT,
               false);
        Buffer(ssbo, local, VK_MEMORY_PROPERTY_DEVICE_LOCAL_BIT, true);
        void *addr;
        Check(vkMapMemory(device, mapped, 0, VK_WHOLE_SIZE, 0, &addr));
        slots = new (addr) Slot[capacity]{};
        VkDescriptorSetLayoutBinding binding{0, VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, 1, VK_SHADER_STAGE_COMPUTE_BIT};
        VkDescriptorSetLayoutCreateInfo li{VK_STRUCTURE_TYPE_DESCRIPTOR_SET_LAYOUT_CREATE_INFO, nullptr, 0, 1,
                                           &binding};
        Check(vkCreateDescriptorSetLayout(device, &li, nullptr, &layout));
        VkDescriptorPoolSize size{VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, 1};
        VkDescriptorPoolCreateInfo pi{VK_STRUCTURE_TYPE_DESCRIPTOR_POOL_CREATE_INFO, nullptr, 0, 1, 1, &size};
        Check(vkCreateDescriptorPool(device, &pi, nullptr, &descriptors));
        VkDescriptorSetAllocateInfo ai{VK_STRUCTURE_TYPE_DESCRIPTOR_SET_ALLOCATE_INFO, nullptr, descriptors, 1,
                                       &layout};
        Check(vkAllocateDescriptorSets(device, &ai, &set));
        VkDescriptorBufferInfo bi{ssbo, 0, VK_WHOLE_SIZE};
        VkWriteDescriptorSet write{VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET, nullptr, set, 0, 0, 1,
                                   VK_DESCRIPTOR_TYPE_STORAGE_BUFFER,      nullptr, &bi};
        vkUpdateDescriptorSets(device, 1, &write, 0, nullptr);
        VkPushConstantRange range{VK_SHADER_STAGE_COMPUTE_BIT, 0, 12};
        VkPipelineLayoutCreateInfo pl{VK_STRUCTURE_TYPE_PIPELINE_LAYOUT_CREATE_INFO, nullptr, 0, 1, &layout, 1, &range};
        Check(vkCreatePipelineLayout(device, &pl, nullptr, &pipelineLayout));
        std::ifstream file(path, std::ios::binary | std::ios::ate);
        auto bytes = std::streamoff(file.tellg());
        if (bytes <= 0 || bytes % 4)
            throw std::runtime_error("invalid shader");
        std::vector<Word> code(bytes / 4);
        file.seekg(0);
        if (!file.read(reinterpret_cast<char *>(code.data()), bytes))
            throw std::runtime_error("shader read");
        VkShaderModuleCreateInfo sm{VK_STRUCTURE_TYPE_SHADER_MODULE_CREATE_INFO, nullptr, 0, size_t(bytes),
                                    code.data()};
        Check(vkCreateShaderModule(device, &sm, nullptr, &shader));
        VkComputePipelineCreateInfo cp{VK_STRUCTURE_TYPE_COMPUTE_PIPELINE_CREATE_INFO};
        cp.stage = {VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO,
                    nullptr,
                    0,
                    VK_SHADER_STAGE_COMPUTE_BIT,
                    shader,
                    "main"};
        cp.layout = pipelineLayout;
        Check(vkCreateComputePipelines(device, VK_NULL_HANDLE, 1, &cp, nullptr, &pipeline));
        VkCommandPoolCreateInfo pc{VK_STRUCTURE_TYPE_COMMAND_POOL_CREATE_INFO, nullptr,
                                   VK_COMMAND_POOL_CREATE_RESET_COMMAND_BUFFER_BIT, family};
        Check(vkCreateCommandPool(device, &pc, nullptr, &pool));
        VkCommandBufferAllocateInfo ca{VK_STRUCTURE_TYPE_COMMAND_BUFFER_ALLOCATE_INFO, nullptr, pool,
                                       VK_COMMAND_BUFFER_LEVEL_PRIMARY, 1};
        Check(vkAllocateCommandBuffers(device, &ca, &cmd));
        VkSemaphoreTypeCreateInfo type{VK_STRUCTURE_TYPE_SEMAPHORE_TYPE_CREATE_INFO, nullptr,
                                       VK_SEMAPHORE_TYPE_TIMELINE, 0};
        VkSemaphoreCreateInfo sc{VK_STRUCTURE_TYPE_SEMAPHORE_CREATE_INFO, &type};
        Check(vkCreateSemaphore(device, &sc, nullptr, &timeline));
    }

    Reason Run(Slot *data, Word first, Word count, Word cap)
    {
        if (data != slots || cap != capacity)
            return Device;
        if (tick > UINT64_MAX - 2)
            return Overflow;
        if (!tick)
            Telemetry("before");
        VkCommandBufferBeginInfo begin{VK_STRUCTURE_TYPE_COMMAND_BUFFER_BEGIN_INFO};
        if (vkBeginCommandBuffer(cmd, &begin))
            return Device;
        VkDeviceSize start = first * sizeof(Slot), bytes = count * sizeof(Slot);
        VkDeviceSize left = (cap - first) * sizeof(Slot);
        VkBufferCopy regions[] = {{start, start, bytes < left ? bytes : left}, {0, 0, bytes > left ? bytes - left : 0}};
        Word copies = bytes > left ? 2 : 1;
        auto barrier = [&](VkPipelineStageFlags from, VkAccessFlags src, VkPipelineStageFlags to, VkAccessFlags dst) {
            VkMemoryBarrier b{VK_STRUCTURE_TYPE_MEMORY_BARRIER, nullptr, src, dst};
            vkCmdPipelineBarrier(cmd, from, to, 0, 1, &b, 0, nullptr, 0, nullptr);
        };
        vkCmdCopyBuffer(cmd, host, ssbo, copies, regions);
        barrier(VK_PIPELINE_STAGE_TRANSFER_BIT, VK_ACCESS_TRANSFER_WRITE_BIT, VK_PIPELINE_STAGE_COMPUTE_SHADER_BIT,
                VK_ACCESS_SHADER_READ_BIT | VK_ACCESS_SHADER_WRITE_BIT);
        vkCmdBindPipeline(cmd, VK_PIPELINE_BIND_POINT_COMPUTE, pipeline);
        vkCmdBindDescriptorSets(cmd, VK_PIPELINE_BIND_POINT_COMPUTE, pipelineLayout, 0, 1, &set, 0, nullptr);
        Word args[] = {first, count, cap - 1};
        vkCmdPushConstants(cmd, pipelineLayout, VK_SHADER_STAGE_COMPUTE_BIT, 0, sizeof(args), args);
        vkCmdDispatch(cmd, (count + 63) / 64, 1, 1);
        barrier(VK_PIPELINE_STAGE_COMPUTE_SHADER_BIT, VK_ACCESS_SHADER_WRITE_BIT, VK_PIPELINE_STAGE_TRANSFER_BIT,
                VK_ACCESS_TRANSFER_READ_BIT);
        vkCmdCopyBuffer(cmd, ssbo, host, copies, regions);
        barrier(VK_PIPELINE_STAGE_TRANSFER_BIT, VK_ACCESS_TRANSFER_WRITE_BIT, VK_PIPELINE_STAGE_HOST_BIT,
                VK_ACCESS_HOST_READ_BIT);
        if (vkEndCommandBuffer(cmd))
            return Device;
        Ticket ready = tick + 1, finished = tick + 2;
        VkSemaphoreSignalInfo signal{VK_STRUCTURE_TYPE_SEMAPHORE_SIGNAL_INFO, nullptr, timeline, ready};
        if (vkSignalSemaphore(device, &signal))
            return Device;
        VkTimelineSemaphoreSubmitInfo values{
            VK_STRUCTURE_TYPE_TIMELINE_SEMAPHORE_SUBMIT_INFO, nullptr, 1, &ready, 1, &finished};
        VkPipelineStageFlags stage = VK_PIPELINE_STAGE_TRANSFER_BIT;
        VkSubmitInfo submit{VK_STRUCTURE_TYPE_SUBMIT_INFO, &values, 1, &timeline, &stage, 1, &cmd, 1, &timeline};
        if (vkQueueSubmit(queue, 1, &submit, VK_NULL_HANDLE))
            return Device;
        VkSemaphoreWaitInfo wait{VK_STRUCTURE_TYPE_SEMAPHORE_WAIT_INFO, nullptr, 0, 1, &timeline, &finished};
        auto result = vkWaitSemaphores(device, &wait, 2000000000ull);
        if (result != VK_SUCCESS)
            return result == VK_TIMEOUT ? Timeout : Device;
        if (!tick)
            Telemetry("after");
        tick = finished;
        return Allow;
    }
    ~Vulkan()
    {
        if (device)
        {
            vkDeviceWaitIdle(device);
            vkDestroySemaphore(device, timeline, nullptr);
            vkDestroyCommandPool(device, pool, nullptr);
            vkDestroyPipeline(device, pipeline, nullptr);
            vkDestroyShaderModule(device, shader, nullptr);
            vkDestroyPipelineLayout(device, pipelineLayout, nullptr);
            vkDestroyDescriptorPool(device, descriptors, nullptr);
            vkDestroyDescriptorSetLayout(device, layout, nullptr);
            if (slots)
                vkUnmapMemory(device, mapped);
            vkDestroyBuffer(device, host, nullptr);
            vkDestroyBuffer(device, ssbo, nullptr);
            vkFreeMemory(device, mapped, nullptr);
            vkFreeMemory(device, local, nullptr);
            vkDestroyDevice(device, nullptr);
        }
        vkDestroyInstance(instance, nullptr);
    }
};
} // namespace CastLane
